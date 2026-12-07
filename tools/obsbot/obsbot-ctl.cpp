// obsbot-ctl — put an OBSBOT camera into the mode we stream in, using the
// vendor's own SDK (libdev).
//
// The SDK is committed in vendor/obsbot-sdk/ (with OBSBOT's permission) and
// arrives with the normal update; build.sh in this directory compiles this
// file against it on the box, and the app runs build.sh itself the first time
// it needs the tool. If the build fails the app falls back to obsbot-xu.py,
// which covers AI tracking and auto-sleep but not the gesture switches —
// those are only reachable through the SDK.
//
// Usage:
//   obsbot-ctl status <video-device>
//   obsbot-ctl apply  <video-device>
//   obsbot-ctl serve  <video-device>
//
// status/apply print exactly one line starting with "OBSBOT_JSON " (the SDK
// writes its own debug chatter to stdout too, so callers must look for the
// prefix). Exit 0 when the command ran (including "no OBSBOT at that device").
//
// serve keeps the camera open for gimbal moves finer than V4L2 allows (V4L2
// pan/tilt cannot move less than 1 degree; the SDK goes to ~0.1). It prints
// one OBSBOT_JSON line once the camera is found ({"ready":true,...} or
// {"ready":false}), then answers each stdin line with one OBSBOT_JSON line:
//   state                 -> {"ok":true,"yaw":<deg>,"pitch":<deg>}
//   angle <yaw> <pitch>   -> {"ok":true|false}   (motor degrees, absolute)
// It exits when stdin closes or the camera is unplugged.

#include <chrono>
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <iostream>
#include <sstream>
#include <string>
#include <thread>

#include <dev/devs.hpp>

namespace {

std::string realPath(const std::string &p) {
  char buf[PATH_MAX];
  return realpath(p.c_str(), buf) ? std::string(buf) : p;
}

std::string esc(const std::string &s) {
  std::string o;
  for (char c : s) {
    if (c == '"' || c == '\\') o += '\\';
    if (static_cast<unsigned char>(c) >= 0x20) o += c;
  }
  return o;
}

const char *productName(ObsbotProductType t) {
  switch (t) {
  case ObsbotProdTiny2: return "OBSBOT Tiny 2";
  case ObsbotProdTiny2Lite: return "OBSBOT Tiny 2 Lite";
  case ObsbotProdTinySE: return "OBSBOT Tiny SE";
  case ObsbotProdTiny: return "OBSBOT Tiny";
  case ObsbotProdTiny4k: return "OBSBOT Tiny 4K";
  default: return "OBSBOT";
  }
}

// Models this tool changes settings on. Everything else is reported only.
bool managed(ObsbotProductType t) {
  return t == ObsbotProdTiny2 || t == ObsbotProdTiny2Lite || t == ObsbotProdTinySE;
}

void emit(const std::string &json) {
  std::cout << std::flush;
  std::cout << "OBSBOT_JSON " << json << std::endl;
}

std::string gesturesJson(std::shared_ptr<Device> d, bool &allOff, bool &readOk) {
  Device::AiStatus ai{};
  readOk = d->aiGetAiStatusR(&ai) == RM_RET_OK;
  allOff = readOk && !ai.gesture_target && !ai.gesture_zoom && !ai.gesture_dynamic_zoom;
  std::ostringstream o;
  if (!readOk) return "null";
  o << "{\"target\":" << (ai.gesture_target ? "true" : "false")
    << ",\"zoom\":" << (ai.gesture_zoom ? "true" : "false")
    << ",\"dynamicZoom\":" << (ai.gesture_dynamic_zoom ? "true" : "false") << "}";
  return o.str();
}

}  // namespace

int serve(std::shared_ptr<Device> dev) {
  const std::string sn = dev->devSn();
  // Unplugged: leave, and let the app start a fresh server when it is back.
  Devices::get().setDevChangedCallback([](std::string dev_sn, bool in, void *p) {
    if (!in && dev_sn == *static_cast<std::string *>(p)) { std::cout << std::flush; std::_Exit(3); }
  }, const_cast<std::string *>(&sn));

  std::ostringstream ready;
  ready << "{\"ready\":true,\"model\":\"" << productName(dev->productType()) << "\",\"serial\":\"" << esc(sn) << "\"}";
  emit(ready.str());

  std::string line;
  while (std::getline(std::cin, line)) {
    char cmd[16] = {0};
    float a = 0, b = 0;
    int n = std::sscanf(line.c_str(), "%15s %f %f", cmd, &a, &b);
    std::ostringstream o;
    if (n >= 1 && std::string(cmd) == "state") {
      Device::AiGimbalStateInfo st{};
      bool ok = dev->aiGetGimbalStateR(&st) == RM_RET_OK;
      o << "{\"ok\":" << (ok ? "true" : "false") << ",\"yaw\":" << st.yaw_motor << ",\"pitch\":" << st.pitch_motor << "}";
    } else if (n == 3 && std::string(cmd) == "angle") {
      bool ok = dev->aiSetGimbalMotorAngleR(b, a) == RM_RET_OK;
      o << "{\"ok\":" << (ok ? "true" : "false") << "}";
    } else if (n >= 1 && std::string(cmd) == "quit") {
      break;
    } else {
      o << "{\"ok\":false,\"error\":\"bad command\"}";
    }
    emit(o.str());
  }
  return 0;
}

int main(int argc, char **argv) {
  if (argc != 3 || (std::string(argv[1]) != "status" && std::string(argv[1]) != "apply" &&
                    std::string(argv[1]) != "serve")) {
    std::cerr << "usage: obsbot-ctl status|apply|serve <video-device>" << std::endl;
    return 2;
  }
  const std::string action = argv[1];
  const std::string want = realPath(argv[2]);

  Devices::get().setEnableMdnsScan(false);

  // Discovery is asynchronous; a USB camera shows up in ~3.5 s.
  std::shared_ptr<Device> dev;
  for (int i = 0; i < 80 && !dev; i++) {
    for (auto &d : Devices::get().getDevList()) {
      if (realPath(d->videoDevPath()) == want) { dev = d; break; }
    }
    if (!dev) std::this_thread::sleep_for(std::chrono::milliseconds(100));
  }

  if (action == "serve") {
    if (!dev || !managed(dev->productType())) { emit("{\"ready\":false}"); return 0; }
    return serve(dev);
  }

  std::ostringstream o;
  o << "{\"device\":\"" << esc(argv[2]) << "\",\"sdk\":true";
  if (!dev) {
    o << ",\"found\":false}";
    emit(o.str());
    return 0;
  }

  const ObsbotProductType type = dev->productType();
  o << ",\"found\":true,\"model\":\"" << productName(type) << "\",\"productType\":" << static_cast<int>(type)
    << ",\"serial\":\"" << esc(dev->devSn()) << "\",\"firmware\":\"" << esc(dev->devVersion()) << "\""
    << ",\"managed\":" << (managed(type) ? "true" : "false");

  bool allOff = false, readOk = false;
  if (action == "apply" && managed(type)) {
    // Asleep, the camera ignores most settings.
    dev->cameraSetDevRunStatusR(Device::DevStatusRun);
    std::this_thread::sleep_for(std::chrono::milliseconds(300));

    std::ostringstream errs;
    auto step = [&](const char *name, int32_t rc) { if (rc != RM_RET_OK) errs << (errs.tellp() ? "," : "") << "\"" << name << "\""; };
    step("aiMode", dev->cameraSetAiModeU(Device::AiWorkModeNone));
    step("bootMode", dev->cameraSetBootModeU(Device::AiWorkModeNone, Device::AiSubModeNormal));
    step("suspendTime", dev->cameraSetSuspendTimeU(0));
    step("gestureTarget", dev->aiSetGestureCtrlIndividualR(0, false));
    step("gestureZoom", dev->aiSetGestureCtrlIndividualR(1, false));
    step("gestureDynamicZoom", dev->aiSetGestureCtrlIndividualR(2, false));
    // Documented for the Meet series only; harmless where unsupported, and
    // the Tiny 2 honours the same setting through obsbot-xu.py.
    dev->cameraSetDisableSleepWithoutStreamU(true);

    std::this_thread::sleep_for(std::chrono::milliseconds(400));
    o << ",\"failed\":[" << errs.str() << "]";
  }

  o << ",\"gestures\":" << gesturesJson(dev, allOff, readOk);
  if (action == "apply" && managed(type)) o << ",\"ok\":" << (allOff ? "true" : "false");
  o << "}";
  emit(o.str());
  return 0;
}
