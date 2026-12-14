// dp-oc-watchdog — keep the Intel PCH "OC" watchdog armed while the box is healthy,
// so a box that freezes is reset by the chipset instead of sitting dead until someone
// pulls the plug.
//
// Why this and not /dev/watchdog: the iTCO watchdog that systemd pets cannot reset
// these Alder Lake-N boards. The BIOS routes its first timeout to an SMI handler that
// clears it (SMI_EN.TCO_EN=1), and locks that routing (TCO1_CNT.TCO_LOCK=1), so the
// second timeout that would reset the board never comes. Proven 2026-12-13: a kernel
// crash with kernel.panic=0 left 85E4 and b1b5 dead for 10-15 minutes with iTCO armed.
//
// The OC watchdog is a separate PMC timer that resets the platform directly, with no
// SMI in the path. GMKtec ships it disabled and hidden in setup, but the register is
// not locked: armed from Linux and left unpetted, it reset both boxes in 92 s, and the
// BIOS disarms it again at POST, so there is no reboot loop. Mainline only has a driver
// for it (intel_oc_wdt) from 6.16 and it needs an ACPI device the BIOS does not publish,
// so we drive the register ourselves.
//
// Register (PMC ACPI I/O base + 0x54, OC_WDT_CTL), per drivers/watchdog/intel_oc_wdt.c:
//   bits 9:0  timeout in seconds, minus one
//   bit 12    lock — once set, EN and the timeout cannot change until reset
//   bit 14    enable
//   bit 23    FAILURE_STS — set at POST when the previous reset was this watchdog firing:
//             0x00002000 before our first test reset, 0x00802000 after it, with bits
//             24/25 already consumed by the BIOS. It is NOT cleared by an ordinary reboot
//             on these boards, so we clear it once we have logged it.
//   bits 24/25 hardware status: the watchdog fired (write 1 to clear)
//   bit 31    reload ("pet")
// It needs 32-bit writes: byte-wide writes through /dev/port are silently ignored.
//
// What counts as healthy: this loop runs, and a small file on the root filesystem can be
// written and fsync'd. A dead kernel stops the loop; a hung disk blocks the fsync. Either
// way the pets stop and the board resets `timeout` seconds later. An fsync that fails
// with an error (disk full, read-only remount) still pets — the kernel is alive and a
// reboot would not help.
//
// Usage: dp-oc-watchdog [TIMEOUT_SECONDS [PET_INTERVAL_SECONDS]]   (defaults 180, 10)
// Built and installed by migrations/0035-oc-watchdog.sh.
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/io.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>

#define OC_OFFSET   0x54
#define TOV_MASK    0x3ffu
#define LCK         (1u << 12)
#define EN          (1u << 14)
#define FAILURE_STS (1u << 23)
#define STS         ((1u << 24) | (1u << 25))
#define RLD         (1u << 31)

#define HEARTBEAT   "/var/lib/dp-oc-watchdog/heartbeat"

// PCH SMBus device IDs whose PMC we have tested this on. Anything else: do nothing.
static const unsigned SUPPORTED_PCH[] = {
    0x54a3,  // Alder Lake-N (N97 GMKtec G5, N100) — tested on 85E4 and b1b5
};

static volatile sig_atomic_t stopping;
static void on_signal(int sig) { (void)sig; stopping = 1; }

static unsigned read_hex(const char *path) {
    FILE *f = fopen(path, "r");
    unsigned v = 0;
    if (f) { if (fscanf(f, "%x", &v) != 1) v = 0; fclose(f); }
    return v;
}

static int supported_pch(void) {
    if (read_hex("/sys/bus/pci/devices/0000:00:1f.4/vendor") != 0x8086) return 0;
    unsigned dev = read_hex("/sys/bus/pci/devices/0000:00:1f.4/device");
    for (size_t i = 0; i < sizeof SUPPORTED_PCH / sizeof *SUPPORTED_PCH; i++)
        if (dev == SUPPORTED_PCH[i]) return 1;
    return 0;
}

// The PMC's ACPI I/O block, from the kernel's own resource map.
static unsigned pm_base(void) {
    FILE *f = fopen("/proc/ioports", "r");
    char line[256];
    unsigned start = 0, end = 0;
    if (!f) return 0;
    while (fgets(line, sizeof line, f)) {
        if (strstr(line, "ACPI PM1a_EVT_BLK") && sscanf(line, " %x-%x", &start, &end) == 2) break;
        start = 0;
    }
    fclose(f);
    return start;
}

static void heartbeat(void) {
    static int last_errno;
    char buf[64];
    int n = snprintf(buf, sizeof buf, "%ld\n", (long)time(NULL));
    int fd = open(HEARTBEAT, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    int err = 0;
    if (fd < 0) err = errno;
    else {
        if (write(fd, buf, (size_t)n) != n) err = errno ? errno : EIO;
        else if (fsync(fd) != 0) err = errno;
        close(fd);
    }
    if (err != last_errno) {
        if (err) printf("heartbeat write failed: %s (still petting — the kernel is alive)\n", strerror(err));
        else printf("heartbeat writes are working again\n");
        last_errno = err;
    }
}

int main(int argc, char **argv) {
    unsigned timeout = argc > 1 ? (unsigned)atoi(argv[1]) : 180;
    unsigned interval = argc > 2 ? (unsigned)atoi(argv[2]) : 10;
    setvbuf(stdout, NULL, _IOLBF, 0);

    if (timeout < 30 || timeout > 1024 || interval < 1 || interval * 3 > timeout) {
        fprintf(stderr, "bad arguments: timeout 30..1024 s, interval at most a third of it\n");
        return 2;
    }
    if (!supported_pch()) {
        printf("not a supported Intel PCH (00:1f.4 %04x:%04x) — not arming anything\n",
               read_hex("/sys/bus/pci/devices/0000:00:1f.4/vendor"),
               read_hex("/sys/bus/pci/devices/0000:00:1f.4/device"));
        return 0;
    }
    unsigned base = pm_base();
    if (!base) { printf("no ACPI PM1a_EVT_BLK in /proc/ioports — not arming anything\n"); return 0; }
    unsigned short reg = (unsigned short)(base + OC_OFFSET);
    if (ioperm(reg, 4, 1) != 0) { perror("ioperm"); return 1; }
    // Never page-fault on a hung disk inside the pet loop.
    if (mlockall(MCL_CURRENT | MCL_FUTURE) != 0) perror("mlockall (continuing)");

    unsigned v = inl(reg);
    printf("OC_WDT_CTL at 0x%04x reads 0x%08x\n", reg, v);
    if (v & (STS | FAILURE_STS)) {
        printf("THE PREVIOUS BOOT ENDED IN A WATCHDOG RESET — the box froze and was recovered (OC_WDT_CTL 0x%08x)\n", v);
        // Clear both so the next boot only reports a NEW watchdog reset. Bits 24/25 are
        // write-1-to-clear; FAILURE_STS turned out to be sticky across ordinary reboots on
        // these boards (it survived a panic reboot on b1b5), so we clear it ourselves.
        outl((v & ~RLD & ~FAILURE_STS) | (v & STS), reg);
        unsigned after = inl(reg);
        if (after & (STS | FAILURE_STS)) printf("could not clear the reset flag (0x%08x)\n", after);
        v = after;
    }

    int locked = (v & LCK) != 0;
    if (locked && !(v & EN)) { printf("watchdog is disabled and locked by firmware — cannot use it\n"); return 0; }
    if (locked) {
        timeout = (v & TOV_MASK) + 1;
        printf("watchdog is locked by firmware, already enabled at %u s — petting it as-is\n", timeout);
    } else {
        unsigned cfg = (v & ~STS & ~RLD & ~TOV_MASK) | (timeout - 1);
        outl(cfg, reg);
        outl(cfg | EN, reg);
        outl(cfg | EN | RLD, reg);
        v = inl(reg);
        if (!(v & EN)) { printf("enable bit did not stick (0x%08x) — not arming anything\n", v); return 0; }
        printf("armed: the box resets if it stops responding for %u s (pet every %u s)\n", (v & TOV_MASK) + 1, interval);
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_signal;
    sigaction(SIGTERM, &sa, NULL);
    sigaction(SIGINT, &sa, NULL);

    while (!stopping) {
        heartbeat();
        outl((inl(reg) & ~STS) | RLD, reg);
        struct timespec ts = { (time_t)interval, 0 };
        nanosleep(&ts, NULL);  // a signal cuts this short, which is what we want
    }

    if (!locked) {
        outl(inl(reg) & ~STS & ~RLD & ~EN, reg);
        printf("stopped cleanly — watchdog disarmed (0x%08x)\n", inl(reg));
    } else {
        printf("stopping — watchdog is locked on and will reset the box in %u s unless restarted\n", timeout);
    }
    return 0;
}
