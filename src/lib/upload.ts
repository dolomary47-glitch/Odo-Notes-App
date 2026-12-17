import { mediaUpload, type UploadedMedia } from '@/lib/tauri-api';

export type { UploadedMedia };

/**
 * Upload an image or audio file to the Rust core (media files live on disk
 * and are streamed over the `odo-media://` protocol).
 * Returns the media URL that can be embedded in note markdown.
 */
export async function uploadMediaFile(file: File): Promise<UploadedMedia> {
  try {
    return await mediaUpload(file);
  } catch (error) {
    const message =
      typeof error === 'string'
        ? error
        : error instanceof Error
          ? error.message
          : 'Upload failed';
    throw new Error(message);
  }
}

/** True when a file can be attached as note media */
export function isMediaFile(file: File): boolean {
  return file.type.startsWith('image/') || file.type.startsWith('audio/');
}

/** Build markdown for an uploaded media item */
export function mediaToMarkdown(media: UploadedMedia): string {
  const safeName = media.name.replace(/[[\]()]/g, ' ').trim() || 'file';
  if (media.mimeType.startsWith('audio/')) {
    return `![audio: ${safeName}](${media.url})`;
  }
  return `![${safeName}](${media.url})`;
}
