import type { IPlatformInfo } from "@/common/IPlatformInfo";

// The x64 Windows build runs on ARM64 PCs under emulation, and auto-update
// keeps it on x64 (process.arch is x64 there). This notice is how those users
// find out the native ARM64 build exists.
//
// MSI installs don't get it: IT deploys those, and the per-user installer it
// would point to leaves a second copy next to the managed one. Admins switch
// by deploying the ARM64 MSI (docs/installation/windows-enterprise.md).

export const ARM64_BUILD_NOTICE_DISMISSED_KEY = "arm64BuildNoticeDismissed";

export const ARM64_BUILD_DOCS_URL = "https://godolatunji.github.io/Jazzy-Studio/installation/windows/#windows-on-arm";

type NoticePlatform = Pick<IPlatformInfo, "isWindows" | "runningUnderArm64Translation" | "isPortable" | "isMsi">;

export function shouldOfferArm64Build(platform: NoticePlatform, dismissed: boolean): boolean {
  return !!platform.isWindows && !!platform.runningUnderArm64Translation && !platform.isMsi && !dismissed;
}

/**
 * The latest GitHub release, which carries both ARM64 builds
 * (`Jazzy Studio Setup X.Y.Z-arm64.exe` and `Jazzy Studio-X.Y.Z-arm64-portable.exe`).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function arm64BuildDownloadUrl(_platform: NoticePlatform): string {
  return "https://github.com/godolatunji/Jazzy-Studio/releases/latest";
}
