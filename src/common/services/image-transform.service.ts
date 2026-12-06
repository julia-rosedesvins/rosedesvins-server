import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import * as sharp from 'sharp';
import { promises as fs } from 'fs';

export type ImagePreset = 'photo16x9' | 'logo1x1';

export interface TransformedImage {
  buffer: Buffer;
  contentType: 'image/webp';
  extension: 'webp';
  width: number;
  height: number;
}

const MIN_SIDE = 600;
const WEBP_QUALITY = 80;

const PRESETS: Record<
  ImagePreset,
  { ratio: number; maxWidth: number; maxHeight: number }
> = {
  photo16x9: { ratio: 16 / 9, maxWidth: 1600, maxHeight: 900 },
  logo1x1: { ratio: 1, maxWidth: 1200, maxHeight: 1200 },
};

@Injectable()
export class ImageTransformService {
  private readonly logger = new Logger(ImageTransformService.name);

  async transform(
    input: Buffer | Express.Multer.File,
    preset: ImagePreset,
  ): Promise<TransformedImage> {
    const sourceBuffer = await this.resolveBuffer(input);

    let pipeline = sharp(sourceBuffer).rotate();
    const metadata = await pipeline.metadata();
    const width = metadata.width || 0;
    const height = metadata.height || 0;

    if (!width || !height) {
      throw new BadRequestException('Image invalide : dimensions introuvables.');
    }

    if (Math.min(width, height) < MIN_SIDE) {
      throw new BadRequestException(
        `Image trop petite : le côté le plus court doit faire au moins ${MIN_SIDE} px (reçu ${Math.min(width, height)} px).`,
      );
    }

    const { width: outW, height: outH } = this.computeOutputSize(
      width,
      height,
      PRESETS[preset],
    );

    try {
      // Re-create pipeline after metadata read (sharp pipelines are consumable)
      const buffer = await sharp(sourceBuffer)
        .rotate()
        .resize(outW, outH, {
          fit: 'cover',
          position: 'centre',
        })
        .webp({ quality: WEBP_QUALITY })
        .toBuffer();

      return {
        buffer,
        contentType: 'image/webp',
        extension: 'webp',
        width: outW,
        height: outH,
      };
    } catch (error: any) {
      this.logger.warn(`Image transform failed: ${error?.message || error}`);
      if (error instanceof BadRequestException) throw error;
      throw new BadRequestException(
        'Image invalide ou format non supporté. Utilisez JPEG, PNG, WebP ou GIF.',
      );
    }
  }

  private computeOutputSize(
    sourceW: number,
    sourceH: number,
    preset: { ratio: number; maxWidth: number; maxHeight: number },
  ): { width: number; height: number } {
    const { ratio, maxWidth, maxHeight } = preset;

    let cropW: number;
    let cropH: number;
    if (sourceW / sourceH > ratio) {
      cropH = sourceH;
      cropW = sourceH * ratio;
    } else {
      cropW = sourceW;
      cropH = sourceW / ratio;
    }

    const scale = Math.min(1, maxWidth / cropW, maxHeight / cropH);
    return {
      width: Math.max(1, Math.round(cropW * scale)),
      height: Math.max(1, Math.round(cropH * scale)),
    };
  }

  private async resolveBuffer(input: Buffer | Express.Multer.File): Promise<Buffer> {
    if (Buffer.isBuffer(input)) {
      return input;
    }

    if (input.buffer?.length) {
      return input.buffer;
    }

    if (input.path) {
      return fs.readFile(input.path);
    }

    throw new BadRequestException('Aucun fichier image fourni.');
  }
}
