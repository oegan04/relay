import type { SourceHint } from "./engine.js";

export type Platform = "ios" | "android" | "desktop";

export function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  const iPadOnDesktopUa = /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1;
  if (/iPad|iPhone|iPod/.test(ua) || iPadOnDesktopUa) return "ios";
  if (/Android/.test(ua)) return "android";
  return "desktop";
}

export interface Guidance {
  title: string;
  steps: string[];
  footnote: string;
}

/**
 * The whole point of the portal is that the file arriving here is the file on
 * the phone. On iOS the browser's photo picker is the one step that can silently
 * re-encode video and convert HEIC to JPEG, so the instructions steer people to
 * the Files app, which hands over the original bytes untouched.
 */
export function guidanceFor(platform: Platform): Guidance {
  if (platform === "ios") {
    return {
      title: "Keep full quality on iPhone and iPad",
      steps: [
        "In Photos, select the videos and photos you want to send.",
        "Tap Share, then choose “Save to Files” and pick a folder.",
        "Come back here, tap “Choose from Files”, then tap Browse and select them.",
      ],
      footnote:
        "Picking video straight from the photo library lets iOS re-encode it to a smaller H.264 copy, and it converts HEIC photos to JPEG. Going through Files skips that entirely.",
    };
  }
  if (platform === "android") {
    return {
      title: "Keep full quality on Android",
      steps: [
        "Tap “Choose from Files”.",
        "In the picker, open the file manager (often “Browse” or the app drawer) rather than the photo grid.",
        "Select the originals from DCIM/Camera.",
      ],
      footnote:
        "Some gallery apps hand over a downsized copy or strip metadata. The file manager path sends the camera original as-is.",
    };
  }
  return {
    title: "Keep full quality",
    steps: [
      "Drag the files in, or click “Choose from Files”.",
      "Pick the originals rather than anything already exported or shared.",
    ],
    footnote: "Files are sent byte for byte and checked against a SHA-256 digest on arrival. Nothing is re-encoded.",
  };
}

export interface PickWarning {
  filename: string;
  message: string;
}

/**
 * Spot the fingerprints of a picker that handed over a converted copy: iOS names
 * re-encoded exports generically and changes the container or format.
 */
export function assessPick(file: File, source: SourceHint, platform: Platform): PickWarning | null {
  if (source !== "photo-library") return null;

  const name = file.name;
  const type = file.type.toLowerCase();

  if (/^video\.(mp4|mov)$/i.test(name) || (platform === "ios" && type === "video/mp4")) {
    return {
      filename: name,
      message:
        "This looks like a copy the photo picker re-encoded rather than the camera original. Save it to Files first, then send it from there.",
    };
  }
  if (/^image\.jpe?g$/i.test(name) || (platform === "ios" && type === "image/jpeg")) {
    return {
      filename: name,
      message:
        "iOS may have converted this photo to JPEG. If it was shot in HEIC or ProRAW, save it to Files first to keep the original.",
    };
  }
  return null;
}
