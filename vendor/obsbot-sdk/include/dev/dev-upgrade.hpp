#pragma once

#include "util/comm.hpp"

class DevUpgradePrivate;

class DEV_EXPORT DevUpgrade {
public:
	enum DevUgTaskType {
		DevUgTaskUpgrade = 0,    // Device firmware upgrade
		DevUgTaskLog,            // Export logs
		DevUgTaskVerifyFirmware, // 固件校验
	};

	enum DevUgErrType {
		DevUgErrNull = 0,   // Empty message
		DevUgErrOccupied,   // Device is occupied
		DevUgErrPkgOld,     // Upgrade package is too old
		DevUgErrPkgInvalid, // Invalid firmware package
	};

	// Serial upgrade failure stage: distinguish forced recovery connection failures from later upgrade failures.
	enum DevUgFailureStage {
		DevUgFailureStageNone = 0,
		DevUgFailureStageEnterUpgradeMode,
		DevUgFailureStageWaitConnection,
		DevUgFailureStageQueryUpgradeModeState,
		DevUgFailureStageUpgradeProcess,
	};

	// Host-side failure reason when no device error code is available.
	enum DevUgHostErrorCode {
		DevUgHostErrNone = 0,
		DevUgHostErrCommunication = -1,
		DevUgHostErrReconnectTimeout = -2,
		DevUgHostErrModeNotReady = -3,
		DevUgHostErrLocal = -4,
	};

	struct DevUgFailureInfo {
		DevUgFailureStage stage = DevUgFailureStageNone;
		DevUgHostErrorCode host_error_code = DevUgHostErrNone;
		uint8_t device_error_code = 0;  // Raw err_code from the device response; 0 if no valid response is available
		uint8_t upgrade_mode_ready = 0; // The ready field in the QUERY_UPGRADE_MODE_STATE response
	};

	enum DevUgType {
		// Update the upgrade system via UVC first, then update the main system via MTP
		DevUgTypeUvcFirst = 0,
		DevUgTypeUvc, // Upgrade via UVC
		DevUgTypeMtp, // Upgrade via MTP
		DevUgTypeButt,
	};

	typedef std::function<void(void *param, int32_t progress, DevUgErrType type, void *rev_param)>
		UpgradeProgressCallback;

	// If fw_path is empty, find the latest firmware in the specified directory for the upgrade.
	explicit DevUpgrade(const std::string &dev_sn, DevUgTaskType task_type,
						const std::string &fw_path = std::string(""), bool external_dev = false);

	~DevUpgrade();

	// Start the upgrade or log export
	void start();
	// Specify the task type
	void setTaskType(DevUgTaskType task_type, std::vector<Device::AccessoryType> &type);
	// Specify the firmware directory before starting an upgrade
	void setFwDir(const std::string &dir);
	// Set the working directory for ugpatch files to support upgrades of earlier devices
	void setUgPatchDir(const std::string &dir);
	// Specify the log directory before exporting logs
	void setLogDir(const std::string &dir);
	// Upgrade progress callback. On serial upgrade failure, rev_param points to DevUgFailureInfo; copy it within the
	// callback.
	void setUgProgressCallback(UpgradeProgressCallback callback, void *param);
	/**
	 * @brief Enable actual accessory upgrade progress and a no-progress timeout before starting the upgrade.
	 * @param iSeconds Timeout in seconds without reports or progress changes; 0 retains the existing upgrade wait
	 * behavior.
	 */
	void SetAccessoryUpgradeProgressTimeoutSeconds(int32_t iSeconds);
	// Enable TX forced recovery upgrade mode; disabled by default and does not affect normal upgrades
	void setForceUpgrade(bool force_upgrade);
	// Force the upgrade method to UVC or MTP
	void setUpgradeType(DevUgType ug_type);
	// Get the upgrade method for this upgrade
	uint32_t getUpgradeType();

private:
	DECLARE_PRIVATE(DevUpgrade)

	DevUpgradePrivate *d_ptr;
};
