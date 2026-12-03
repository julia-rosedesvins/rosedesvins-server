import { Injectable, Logger, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import * as sharp from 'sharp';
import { VigneronDuMois } from '../schemas/vigneron-du-mois.schema';
import { S3Service } from '../common/services/s3.service';
import { UpsertVigneronDuMoisDto } from './dto/upsert-vigneron-du-mois.dto';

@Injectable()
export class VigneronDuMoisService {
  private readonly logger = new Logger(VigneronDuMoisService.name);

  constructor(
    @InjectModel(VigneronDuMois.name) private readonly model: Model<VigneronDuMois>,
    private readonly s3Service: S3Service,
  ) {}

  /** Ensure a singleton document exists and return it. */
  async getOrCreate(): Promise<VigneronDuMois> {
    let doc = await this.model.findOne().exec();
    if (!doc) {
      doc = await new this.model({
        heading: 'Notre Vigneron du mois',
        paragraph: '',
        imageUrl: '',
        buttonLabel: 'Découvrir',
        buttonUrl: '',
        isActive: false,
      }).save();
    }
    return doc;
  }

  /** Public: active config only (null when inactive). */
  async getActive(): Promise<VigneronDuMois | null> {
    const doc = await this.model.findOne({ isActive: true }).exec();
    if (!doc) return null;
    if (!doc.paragraph?.trim() && !doc.imageUrl?.trim()) return null;
    return doc;
  }

  async upsert(dto: UpsertVigneronDuMoisDto): Promise<VigneronDuMois> {
    const doc = await this.getOrCreate();
    if (dto.heading !== undefined) doc.heading = dto.heading.trim() || 'Notre Vigneron du mois';
    if (dto.paragraph !== undefined) doc.paragraph = dto.paragraph;
    if (dto.buttonLabel !== undefined) doc.buttonLabel = dto.buttonLabel.trim() || 'Découvrir';
    if (dto.buttonUrl !== undefined) doc.buttonUrl = dto.buttonUrl.trim();
    if (dto.isActive !== undefined) doc.isActive = dto.isActive;
    await doc.save();
    return doc;
  }

  async uploadImage(file: Express.Multer.File): Promise<{ imageUrl: string }> {
    const doc = await this.getOrCreate();

    let webpBuffer: Buffer;
    try {
      webpBuffer = await sharp(file.buffer)
        .rotate()
        .resize({ width: 1600, withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
    } catch (error) {
      this.logger.warn(`Invalid vigneron image: ${error.message}`);
      throw new BadRequestException('Invalid image file');
    }

    const key = `vigneron-du-mois/${doc._id}-${Date.now()}.webp`;
    const { url } = await this.s3Service.uploadFileByKey(key, webpBuffer, 'image/webp');

    const previousUrl = doc.imageUrl;
    doc.imageUrl = url;
    await doc.save();

    if (previousUrl && previousUrl !== url) {
      await this.deleteS3ObjectSafe(previousUrl);
    }

    return { imageUrl: url };
  }

  async deleteImage(): Promise<{ success: boolean }> {
    const doc = await this.getOrCreate();
    const previousUrl = doc.imageUrl;
    doc.imageUrl = '';
    await doc.save();
    await this.deleteS3ObjectSafe(previousUrl);
    return { success: true };
  }

  private async deleteS3ObjectSafe(url?: string): Promise<void> {
    if (!url) return;
    try {
      const key = this.extractS3Key(url);
      if (key) await this.s3Service.deleteFile(key);
    } catch (error) {
      this.logger.warn(`Failed to delete S3 image ${url}: ${error.message}`);
    }
  }

  private extractS3Key(url: string): string {
    try {
      const parsed = new URL(url);
      const host = parsed.hostname;
      if (host.includes('.amazonaws.com')) {
        if (host.startsWith('s3.')) {
          return decodeURIComponent(parsed.pathname.split('/').filter(Boolean).slice(1).join('/'));
        }
        return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
      }
    } catch (_) {
      // fall through
    }
    return '';
  }
}
