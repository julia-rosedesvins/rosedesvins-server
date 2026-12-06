import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { StaticExperience } from '../schemas/static-experience.schema';
import { DomainProfile } from '../schemas/domain-profile.schema';
import { CreateStaticExperienceDto } from './dto/create-static-experience.dto';
import { UpdateStaticExperienceDto } from './dto/update-static-experience.dto';
import { S3Service } from '../common/services/s3.service';
import { ImageTransformService } from '../common/services/image-transform.service';
import { slugify, ensureUniqueSlug } from '../common/utils/slug.util';
import { v4 as uuidv4 } from 'uuid';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class StaticExperiencesService {
  private readonly logger = new Logger(StaticExperiencesService.name);

  constructor(
    @InjectModel(StaticExperience.name) private staticExperienceModel: Model<StaticExperience>,
    @InjectModel(DomainProfile.name) private domainProfileModel: Model<DomainProfile>,
    private readonly s3Service: S3Service,
    private readonly imageTransform: ImageTransformService,
  ) {}

  private async generateUniqueSlug(name: string, excludeId?: string): Promise<string> {
    const baseSlug = slugify(name) || 'experience';
    return ensureUniqueSlug(baseSlug, async (candidate) => {
      const [takenByExperience, takenByProfile] = await Promise.all([
        this.staticExperienceModel.exists({
          slug: candidate,
          ...(excludeId ? { _id: { $ne: excludeId } } : {}),
        }),
        this.domainProfileModel.exists({ slug: candidate }),
      ]);
      return !!takenByExperience || !!takenByProfile;
    });
  }

  async loadDataFromJson(): Promise<string[]> {
    try {
      // Read JSON file
      const filePath = path.join(process.cwd(), '..', 'docs', 'csvjson.json');
      const fileContent = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(fileContent);

      this.logger.log(`Loading ${data.length} static experiences from JSON file`);

      // Clear existing data
      await this.staticExperienceModel.deleteMany({});
      this.logger.log('Cleared existing static experiences');

      // Transform and insert data
      const experiencesToInsert = data.map((item: any) => this.mapImportRowToExperience(item));

      // Insert all experiences
      const insertedDocs = await this.staticExperienceModel.insertMany(experiencesToInsert);
      const createdIds = insertedDocs.map(doc => doc._id.toString());

      this.logger.log(`Successfully inserted ${createdIds.length} static experiences`);
      return createdIds;
    } catch (error) {
      this.logger.error('Error loading static experiences from JSON', error);
      throw error;
    }
  }

  /**
   * Map a JSON / Sheet12-style row into a StaticExperience document payload.
   * Supports optional structured mockup fields when present on the row.
   */
  private mapImportRowToExperience(item: any): Record<string, unknown> {
    let openingHoursMap: Map<string, string[]> | null = null;
    if (typeof item.opening_hours === 'string' && item.opening_hours.trim() !== '') {
      openingHoursMap = this.parseOpeningHours(item.opening_hours);
    } else if (item.opening_hours && typeof item.opening_hours === 'object') {
      openingHoursMap = new Map(Object.entries(item.opening_hours));
    }

    return {
      name: item.name || '',
      category: item.category || null,
      address: item.address || null,
      city: item.city || null,
      latitude: item.latitude || null,
      longitude: item.longitude || null,
      rating: item.rating || null,
      reviews: item.reviews || 0,
      website: item.website || null,
      phone: item.phone || null,
      opening_hours: openingHoursMap,
      main_image: item.main_image || null,
      image_1: item.image_1 || null,
      image_2: item.image_2 || null,
      about: item.about || null,
      url: item.url || null,
      domain_name: item.domain_name || item.name || null,
      domain_description: item.domain_description || item.Description || null,
      domain_logo_url: item.domain_logo_url || null,
      domain_profile_pic_url: item.domain_profile_pic_url || null,
      cepages: this.parseStringArrayField(item, ['cepages', 'Cépages']),
      couleurs: this.parseStringArrayField(item, ['couleurs', 'Couleurs', 'couleur']),
      languages: this.parseStringArrayField(item, ['languages', 'Langues', 'language']),
      informationsPratiques: this.parseStringArrayField(item, [
        'informationsPratiques',
        'informations_pratiques',
        'Informations pratiques',
      ]),
      classifications: this.parseStringArrayField(item, [
        'classifications',
        'Classification',
      ]),
      paymentMethods: this.parseStringArrayField(item, [
        'paymentMethods',
        'payment_methods',
        'Moyens de paiement',
      ]),
      prixMini: this.parseOptionalNumber(item['Prix mini'] ?? item.prixMini ?? item.prix_mini),
      prixMaxi: this.parseOptionalNumber(item['Prix maxi'] ?? item.prixMaxi ?? item.prix_maxi),
    };
  }

  private parseStringArrayField(item: any, keys: string[]): string[] {
    for (const key of keys) {
      const value = item?.[key];
      if (value == null || value === '') continue;
      if (Array.isArray(value)) {
        return value.map((v) => String(v).trim()).filter(Boolean);
      }
      if (typeof value === 'string') {
        return value
          .split(/[,;|]/)
          .map((v) => v.trim())
          .filter(Boolean);
      }
    }
    return [];
  }

  private parseOptionalNumber(value: unknown): number | null {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && !Number.isNaN(value)) return value;
    const normalized = String(value).replace(',', '.').replace(/[^\d.-]/g, '');
    if (!normalized) return null;
    const n = Number(normalized);
    return Number.isFinite(n) ? n : null;
  }

  private parseOpeningHours(openingHoursString: string): Map<string, string[]> | null {
    try {
      const openingHoursMap = new Map<string, string[]>();
      
      // Split by newline or comma to get individual day entries
      const dayEntries = openingHoursString.split(/\n|,\s*(?=[A-Z])/);
      
      for (const entry of dayEntries) {
        if (!entry.trim()) continue;
        
        // Match pattern like "Monday: 10 AM–12 PM, 2–7 PM"
        const match = entry.match(/^([A-Za-z]+):\s*(.+)$/);
        if (match) {
          const day = match[1].trim();
          const hours = match[2].trim();
          
          // Split multiple time ranges for the same day
          const timeRanges = hours.split(/,\s*/).filter(range => range.trim() !== '' && range.toLowerCase() !== 'closed');
          
          if (timeRanges.length > 0) {
            openingHoursMap.set(day, timeRanges);
          }
        }
      }
      
      return openingHoursMap.size > 0 ? openingHoursMap : null;
    } catch (error) {
      this.logger.warn('Failed to parse opening hours:', openingHoursString);
      return null;
    }
  }

  async getPublicExperienceById(id: string) {
    if (!Types.ObjectId.isValid(id)) {
      throw new NotFoundException(`Static experience with ID ${id} not found`);
    }

    const experience = await this.staticExperienceModel.findById(id).exec();
    if (!experience) {
      throw new NotFoundException(`Static experience with ID ${id} not found`);
    }

    const buildFullUrl = (url: string | null | undefined): string | null => {
      if (!url) return null;
      return url;
    };

    const openingHours =
      experience.opening_hours instanceof Map
        ? Object.fromEntries(experience.opening_hours.entries())
        : experience.opening_hours || null;

    return {
      domainProfile: {
        _id: experience._id,
        slug: experience.slug || null,
        userId: '',
        domainDescription: experience.domain_description || '',
        domainProfilePictureUrl: buildFullUrl(experience.domain_profile_pic_url || experience.main_image),
        domainLogoUrl: buildFullUrl(experience.domain_logo_url),
        mainImage: buildFullUrl(experience.main_image),
        colorCode: '#3A7B59',
        services: [],
        domainName: experience.domain_name || experience.name,
        siteWeb: experience.website || null,
        phone: experience.phone || null,
        cepages: experience.cepages || [],
        couleurs: experience.couleurs || [],
        languages: experience.languages || [],
        informationsPratiques: experience.informationsPratiques || [],
        classifications: experience.classifications || [],
        paymentMethods: experience.paymentMethods || [],
        prixMini: experience.prixMini ?? null,
        prixMaxi: experience.prixMaxi ?? null,
        openingHours:
          openingHours && typeof openingHours === 'object' && Object.keys(openingHours).length
            ? openingHours
            : null,
        producer: 'non-client',
        hasActiveSubscription: false,
        staticExperienceId: experience._id,
      },
      location: {
        domainLatitude: experience.latitude || null,
        domainLongitude: experience.longitude || null,
        address: experience.address || null,
        city: experience.city || null,
        codePostal: null,
      }
    };
  }

  // CRUD Operations
  async findAll(page: number = 1, limit: number = 10) {
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      this.staticExperienceModel.find().skip(skip).limit(limit).lean().exec(),
      this.staticExperienceModel.countDocuments().exec(),
    ]);
    
    return { items, total, page, limit };
  }

  async findOne(id: string) {
    const experience = await this.staticExperienceModel.findById(id).lean().exec();
    if (!experience) {
      throw new NotFoundException(`Static experience with ID ${id} not found`);
    }
    
    return experience;
  }

  async create(createDto: CreateStaticExperienceDto) {
    const slug = await this.generateUniqueSlug(createDto.name);
    const newExperience = new this.staticExperienceModel({ ...createDto, slug });
    return newExperience.save();
  }

  async update(id: string, updateDto: UpdateStaticExperienceDto) {
    const updatePayload: UpdateStaticExperienceDto & { slug?: string } = { ...updateDto };

    if (updateDto.name) {
      const existing = await this.staticExperienceModel.findById(id).select('name slug').lean().exec();
      if (existing && (existing.name !== updateDto.name || !existing.slug)) {
        updatePayload.slug = await this.generateUniqueSlug(updateDto.name, id);
      }
    }

    const updatedExperience = await this.staticExperienceModel
      .findByIdAndUpdate(id, updatePayload, { new: true })
      .exec();
    if (!updatedExperience) {
      throw new NotFoundException(`Static experience with ID ${id} not found`);
    }
    return updatedExperience;
  }

  async remove(id: string) {
    const experience = await this.staticExperienceModel.findById(id).exec();
    if (!experience) {
      throw new NotFoundException(`Static experience with ID ${id} not found`);
    }

    // Delete main image from S3 if it exists
    if (experience.main_image) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.main_image));
      } catch (error) {
        this.logger.warn(`Failed to delete main image for experience ${id}`, error);
      }
    }

    // Delete domain profile picture from S3 if it exists
    if (experience.domain_profile_pic_url) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.domain_profile_pic_url));
      } catch (error) {
        this.logger.warn(`Failed to delete domain profile picture for experience ${id}`, error);
      }
    }

    // Delete domain logo from S3 if it exists
    if (experience.domain_logo_url) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.domain_logo_url));
      } catch (error) {
        this.logger.warn(`Failed to delete domain logo for experience ${id}`, error);
      }
    }

    await this.staticExperienceModel.findByIdAndDelete(id).exec();
    return { message: 'Static experience deleted successfully' };
  }

  async uploadMainImage(id: string, file: Express.Multer.File): Promise<string> {
    const experience = await this.findOne(id);

    // Delete old image if exists
    if (experience.main_image) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.main_image));
      } catch (error) {
        this.logger.warn(`Failed to delete old main image for experience ${id}`, error);
      }
    }

    const transformed = await this.imageTransform.transform(file, 'photo16x9');
    const key = `static-experiences/${uuidv4()}.webp`;
    const { url: imageUrl } = await this.s3Service.uploadFileByKey(
      key,
      transformed.buffer,
      transformed.contentType,
    );
    await this.staticExperienceModel.findByIdAndUpdate(id, { main_image: imageUrl }).exec();
    return imageUrl;
  }

  async deleteMainImage(id: string) {
    const experience = await this.findOne(id);
    if (!experience.main_image) {
      throw new NotFoundException('No main image found for this experience');
    }

    await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.main_image));
    await this.staticExperienceModel.findByIdAndUpdate(id, { main_image: null }).exec();
    return { message: 'Main image deleted successfully' };
  }

  async uploadDomainProfilePic(id: string, file: Express.Multer.File): Promise<string> {
    const experience = await this.findOne(id);

    if (experience.domain_profile_pic_url) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.domain_profile_pic_url));
      } catch (error) {
        this.logger.warn(`Failed to delete old domain profile picture for experience ${id}`, error);
      }
    }

    const transformed = await this.imageTransform.transform(file, 'photo16x9');
    const key = `static-experiences/domain-profile-pics/${uuidv4()}.webp`;
    const { url } = await this.s3Service.uploadFileByKey(
      key,
      transformed.buffer,
      transformed.contentType,
    );
    await this.staticExperienceModel.findByIdAndUpdate(id, { domain_profile_pic_url: url }).exec();
    return url;
  }

  async uploadDomainLogo(id: string, file: Express.Multer.File): Promise<string> {
    const experience = await this.findOne(id);

    if (experience.domain_logo_url) {
      try {
        await this.s3Service.deleteFile(this.extractS3KeyFromUrl(experience.domain_logo_url));
      } catch (error) {
        this.logger.warn(`Failed to delete old domain logo for experience ${id}`, error);
      }
    }

    const transformed = await this.imageTransform.transform(file, 'logo1x1');
    const key = `static-experiences/domain-logos/${uuidv4()}.webp`;
    const { url } = await this.s3Service.uploadFileByKey(
      key,
      transformed.buffer,
      transformed.contentType,
    );
    await this.staticExperienceModel.findByIdAndUpdate(id, { domain_logo_url: url }).exec();
    return url;
  }

  private extractS3KeyFromUrl(url: string): string {
    const urlParts = url.split('.amazonaws.com/');
    return urlParts[1] || url;
  }
}
