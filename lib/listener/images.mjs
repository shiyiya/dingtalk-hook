// 负责消息图片读取、识别结果整理与相关错误日志输出。
import { extractImageInfos, resolveImages } from '../image_support.mjs';
import { describeImages } from '../qoder.mjs';
import { redactLog } from '../config.mjs';

export function emptyImageBundle() {
  return {
    imageResult: { paths: [], errors: [], cleanup: async () => {} },
    imageText: '',
    imageDescription: '',
  };
}

export async function prepareMessageImages({
  controller, imagesPath, imageInfos, messageId, occurredAt, effectiveConfig, readLabel, describeLabel,
}) {
  const bundle = emptyImageBundle();
  try {
    bundle.imageResult = await resolveImages(imageInfos, controller.signal, {
      anchorMs: occurredAt,
      messageId,
      imagesPath,
    });
  } catch (error) {
    if (controller.signal.aborted) throw error;
    bundle.imageResult.errors.push(String(error?.message ?? error).slice(0, 200));
  }
  for (const err of bundle.imageResult.errors) {
    console.error(`${readLabel}：${redactLog(err, effectiveConfig).slice(0, 300)}`);
  }
  if (bundle.imageResult.paths.length) {
    try {
      const recognized = await describeImages(bundle.imageResult.paths, effectiveConfig, controller.signal);
      bundle.imageText = [recognized.description, recognized.text].filter(Boolean).join('\n');
      bundle.imageDescription = recognized.description;
    } catch (error) {
      if (controller.signal.aborted) {
        await bundle.imageResult.cleanup();
        throw error;
      }
      console.error(`${describeLabel}：${redactLog(String(error?.message ?? error), effectiveConfig).slice(0, 300)}`);
    }
  }
  return bundle;
}

export { extractImageInfos };
