import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ConfigService } from '@nestjs/config';
import { DomainProfile } from '../schemas/domain-profile.schema';
import { User } from '../schemas/user.schema';
import { StaticExperience } from '../schemas/static-experience.schema';
import { PaymentMethods } from '../schemas/payment-methods.schema';
import { Availability } from '../schemas/availability.schema';
import { Subscription, SubscriptionType } from '../schemas/subscriptions.schema';
import { promises as fs } from 'fs';
import { join } from 'path';
import { S3Service } from '../common/services/s3.service';
import { ImageTransformService, ImagePreset } from '../common/services/image-transform.service';
import { slugify, ensureUniqueSlug } from '../common/utils/slug.util';
import { v4 as uuidv4 } from 'uuid';

const AVAILABILITY_DAY_TO_OPENING: Record<string, string> = {
  monday: 'Monday',
  tuesday: 'Tuesday',
  wednesday: 'Wednesday',
  thursday: 'Thursday',
  friday: 'Friday',
  saturday: 'Saturday',
  sunday: 'Sunday',
};

export interface CreateOrUpdateDomainProfileServiceDto {
  domainName?: string;
  domainDescription?: string;
  domainType?: string;
  domainTag?: string;
  domainColor?: string;
  domainProfilePictureUrl?: string;
  domainLogoUrl?: string;
  cepages?: string[];
  couleurs?: string[];
  languages?: string[];
  informationsPratiques?: string[];
  classifications?: string[];
  openingHours?: Record<string, string[]>;
  services?: Array<{
    serviceName: string;
    serviceDescription: string;
    numberOfPeople: string;
    pricePerPerson: number;
    timeOfServiceInMinutes: number;
    numberOfWinesTasted: number;
    languagesOffered: string[];
    serviceBannerUrl?: string;
    isActive: boolean;
    visibleOnPlatform?: boolean;
  }>;
}

/** Platform discovery: live and visible. Missing visibleOnPlatform counts as visible. */
function isPlatformListableService(service: { isActive?: boolean; visibleOnPlatform?: boolean } | null | undefined): boolean {
  if (!service) return false;
  return service.isActive !== false && service.visibleOnPlatform !== false;
}

@Injectable()
export class DomainProfileService {
  constructor(
    @InjectModel(DomainProfile.name) private domainProfileModel: Model<DomainProfile>,
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(StaticExperience.name) private staticExperienceModel: Model<StaticExperience>,
    @InjectModel(PaymentMethods.name) private paymentMethodsModel: Model<PaymentMethods>,
    @InjectModel(Availability.name) private availabilityModel: Model<Availability>,
    @InjectModel(Subscription.name) private subscriptionModel: Model<Subscription>,
    private configService: ConfigService,
    private readonly s3Service: S3Service,
    private readonly imageTransform: ImageTransformService,
  ) {}

  async createOrUpdateDomainProfile(
    userId: string,
    domainProfileDto: CreateOrUpdateDomainProfileServiceDto,
    files?: { 
      domainProfilePicture?: Express.Multer.File[];
      domainLogo?: Express.Multer.File[];
    }
  ): Promise<{
    domainProfile: DomainProfile;
    isNew: boolean;
  }> {
    const userObjectId = new Types.ObjectId(userId);

    // Check if domain profile already exists for file cleanup
    const existingDomainProfile = await this.domainProfileModel.findOne({
      userId: userObjectId
    });

    const existingUser = await this.userModel.findById(userObjectId).select('domainName').lean().exec();
    const domainNameChanged = !!domainProfileDto.domainName && domainProfileDto.domainName !== existingUser?.domainName;

    // Update user's domain name if provided
    if (domainProfileDto.domainName) {
      await this.userModel.findByIdAndUpdate(
        userObjectId,
        { domainName: domainProfileDto.domainName },
        { new: true }
      );
    }

    // Recompute the slug only when the domain name actually changes (or the
    // profile doesn't have one yet) — keeps SEO URLs stable across unrelated edits.
    const needsSlug =
      domainNameChanged ||
      (!!existingDomainProfile && !existingDomainProfile.slug) ||
      (!existingDomainProfile && !!domainProfileDto.domainName);

    let slugToSet: string | undefined;
    if (needsSlug) {
      const baseName = domainProfileDto.domainName || existingUser?.domainName || 'domaine';
      const baseSlug = slugify(baseName) || 'domaine';
      slugToSet = await ensureUniqueSlug(baseSlug, async (candidate) => {
        const [takenByProfile, takenByExperience] = await Promise.all([
          this.domainProfileModel.exists({
            slug: candidate,
            ...(existingDomainProfile ? { _id: { $ne: existingDomainProfile._id } } : {}),
          }),
          this.staticExperienceModel.exists({ slug: candidate }),
        ]);
        return !!takenByProfile || !!takenByExperience;
      });
    }

    // Handle file uploads
    let domainProfilePictureUrl = domainProfileDto.domainProfilePictureUrl;
    let domainLogoUrl = domainProfileDto.domainLogoUrl;

    if (files?.domainProfilePicture?.[0]) {
      // Clean up old file if exists
      if (existingDomainProfile?.domainProfilePictureUrl) {
        await this.deleteFile(existingDomainProfile.domainProfilePictureUrl);
      }
      domainProfilePictureUrl = await this.uploadDomainImageToS3(
        files.domainProfilePicture[0],
        'domain-profiles/profile-pictures',
        'photo16x9',
      );
    }

    if (files?.domainLogo?.[0]) {
      // Clean up old file if exists
      if (existingDomainProfile?.domainLogoUrl) {
        await this.deleteFile(existingDomainProfile.domainLogoUrl);
      }
      domainLogoUrl = await this.uploadDomainImageToS3(
        files.domainLogo[0],
        'domain-profiles/logos',
        'logo1x1',
      );
    }

    const profileData = {
      userId: userObjectId,
      domainDescription: domainProfileDto.domainDescription,
      domainType: domainProfileDto.domainType,
      domainTag: domainProfileDto.domainTag,
      colorCode: domainProfileDto.domainColor,
      domainProfilePictureUrl,
      domainLogoUrl,
      cepages: domainProfileDto.cepages,
      couleurs: domainProfileDto.couleurs,
      languages: domainProfileDto.languages,
      informationsPratiques: domainProfileDto.informationsPratiques,
      classifications: domainProfileDto.classifications,
      openingHours: domainProfileDto.openingHours,
      // Only include services if they are explicitly provided
      ...(domainProfileDto.services !== undefined && { services: domainProfileDto.services })
    };

    if (existingDomainProfile) {
      // Update existing domain profile - only update provided fields
      const updateData: any = {};
      
      if (domainProfileDto.domainDescription !== undefined) {
        updateData.domainDescription = domainProfileDto.domainDescription;
      }
      if (domainProfileDto.domainType !== undefined) {
        updateData.domainType = domainProfileDto.domainType;
      }
      if (domainProfileDto.domainTag !== undefined) {
        updateData.domainTag = domainProfileDto.domainTag;
      }
      if (domainProfileDto.domainColor !== undefined) {
        updateData.colorCode = domainProfileDto.domainColor;
      }
      if (domainProfilePictureUrl !== undefined) {
        updateData.domainProfilePictureUrl = domainProfilePictureUrl;
      }
      if (domainLogoUrl !== undefined) {
        updateData.domainLogoUrl = domainLogoUrl;
      }
      if (domainProfileDto.cepages !== undefined) {
        updateData.cepages = domainProfileDto.cepages;
      }
      if (domainProfileDto.couleurs !== undefined) {
        updateData.couleurs = domainProfileDto.couleurs;
      }
      if (domainProfileDto.languages !== undefined) {
        updateData.languages = domainProfileDto.languages;
      }
      if (domainProfileDto.informationsPratiques !== undefined) {
        updateData.informationsPratiques = domainProfileDto.informationsPratiques;
      }
      if (domainProfileDto.classifications !== undefined) {
        updateData.classifications = domainProfileDto.classifications;
      }
      if (domainProfileDto.openingHours !== undefined) {
        updateData.openingHours = domainProfileDto.openingHours;
      }
      // Only update services if explicitly provided
      if (domainProfileDto.services !== undefined) {
        updateData.services = domainProfileDto.services;
      }
      if (slugToSet) {
        updateData.slug = slugToSet;
      }

      const updatedDomainProfile = await this.domainProfileModel.findByIdAndUpdate(
        existingDomainProfile._id,
        updateData,
        { new: true }
      ).populate('userId', 'firstName lastName email domainName')
       .exec();

      if (!updatedDomainProfile) {
        throw new NotFoundException('Failed to update domain profile');
      }

      return {
        domainProfile: updatedDomainProfile,
        isNew: false
      };
    } else {
      // Create new domain profile - include services with default empty array
      const newDomainProfile = new this.domainProfileModel({
        ...profileData,
        slug: slugToSet,
        services: domainProfileDto.services || [] // Default to empty array for new profiles
      });
      const savedDomainProfile = await newDomainProfile.save();
      
      const populatedDomainProfile = await this.domainProfileModel
        .findById(savedDomainProfile._id)
        .populate('userId', 'firstName lastName email domainName')
        .exec();

      if (!populatedDomainProfile) {
        throw new NotFoundException('Failed to retrieve created domain profile');
      }

      return {
        domainProfile: populatedDomainProfile,
        isNew: true
      };
    }
  }

  async getCurrentUserDomainProfile(userId: string): Promise<DomainProfile | null> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel
      .findOne({ userId: userObjectId })
      .populate('userId', 'domainName')
      .exec();

    return domainProfile;
  }

  /**
   * Get domain profile by ID with user location data (Public API)
   * @param domainId - Domain profile ID
   * @returns Domain profile with location data
   */
  /** Build a full absolute URL from a possibly-relative uploaded-file path. */
  private buildFullMediaUrl(url: string | undefined | null): string | null {
    if (!url) return null;
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return url;
    }
    const backendUrl = this.configService.get<string>('BACKEND_URL') || 'http://localhost:5001';
    return `${backendUrl}${url.startsWith('/') ? '' : '/'}${url}`;
  }

  private formatStaticExperiencePublicResponse(staticExperience: StaticExperience): {
    domainProfile: any;
    location: {
      domainLatitude: number | null;
      domainLongitude: number | null;
      address: string | null;
      city: string | null;
      codePostal: string | null;
    };
  } {
    const se = staticExperience as StaticExperience & {
      cepages?: string[];
      couleurs?: string[];
      languages?: string[];
      informationsPratiques?: string[];
      classifications?: string[];
      paymentMethods?: string[];
      prixMini?: number | null;
      prixMaxi?: number | null;
    };

    return {
      domainProfile: {
        _id: staticExperience._id,
        slug: (staticExperience as any).slug || null,
        userId: '',
        domainDescription: staticExperience.domain_description || '',
        domainProfilePictureUrl: this.buildFullMediaUrl(staticExperience.domain_profile_pic_url || staticExperience.main_image),
        domainLogoUrl: this.buildFullMediaUrl(staticExperience.domain_logo_url),
        mainImage: this.buildFullMediaUrl(staticExperience.main_image),
        colorCode: '#3A7B59',
        services: [],
        domainName: staticExperience.domain_name || staticExperience.name,
        siteWeb: staticExperience.website || null,
        phone: staticExperience.phone || null,
        cepages: se.cepages || [],
        couleurs: se.couleurs || [],
        languages: se.languages || [],
        informationsPratiques: se.informationsPratiques || [],
        classifications: se.classifications || [],
        paymentMethods: se.paymentMethods || [],
        prixMini: se.prixMini ?? null,
        prixMaxi: se.prixMaxi ?? null,
        openingHours: this.openingHoursToObject(staticExperience.opening_hours),
        createdAt: staticExperience.createdAt,
        updatedAt: staticExperience.updatedAt,
        producer: 'non-client',
        hasActiveSubscription: false,
        staticExperienceId: staticExperience._id,
      },
      location: {
        domainLatitude: staticExperience.latitude || null,
        domainLongitude: staticExperience.longitude || null,
        address: staticExperience.address || null,
        city: staticExperience.city || null,
        codePostal: null,
      }
    };
  }

  private openingHoursToObject(
    openingHours?: Map<string, string[]> | Record<string, string[]> | null,
  ): Record<string, string[]> | null {
    if (!openingHours) return null;
    if (openingHours instanceof Map) {
      const obj: Record<string, string[]> = {};
      openingHours.forEach((value, key) => {
        obj[key] = value;
      });
      return Object.keys(obj).length ? obj : null;
    }
    return Object.keys(openingHours).length ? openingHours : null;
  }

  private resolveUserObjectId(
    userId: string | Types.ObjectId | { _id?: Types.ObjectId | string } | undefined,
  ): Types.ObjectId | null {
    if (!userId) return null;
    if (userId instanceof Types.ObjectId) return userId;
    if (typeof userId === 'object' && userId._id) {
      const nested = String(userId._id);
      return Types.ObjectId.isValid(nested) ? new Types.ObjectId(nested) : null;
    }
    const asString = String(userId);
    return Types.ObjectId.isValid(asString) ? new Types.ObjectId(asString) : null;
  }

  private async getPaymentMethodsForUser(userId: string | Types.ObjectId | undefined): Promise<string[]> {
    const oid = this.resolveUserObjectId(userId);
    if (!oid) return [];
    // Match ObjectId or legacy string userId (payment-methods writes sometimes pass a string)
    const pm = await this.paymentMethodsModel
      .findOne({ $or: [{ userId: oid }, { userId: String(oid) }] })
      .select('methods')
      .lean()
      .exec();
    const methods = (pm as { methods?: string[] } | null)?.methods;
    return Array.isArray(methods) ? methods.filter((m) => typeof m === 'string' && m.trim()) : [];
  }

  private async getOpeningHoursFromAvailability(
    userId: string | Types.ObjectId | undefined,
  ): Promise<Record<string, string[]> | null> {
    const oid = this.resolveUserObjectId(userId);
    if (!oid) return null;

    const availability = await this.availabilityModel
      .findOne({ $or: [{ userId: oid }, { userId: String(oid) }] })
      .select('weeklyAvailability isActive')
      .lean()
      .exec();

    if (!availability || availability.isActive === false || !availability.weeklyAvailability) {
      return null;
    }

    const openingHours: Record<string, string[]> = {};
    for (const [dayKey, openingDay] of Object.entries(AVAILABILITY_DAY_TO_OPENING)) {
      const day = (availability.weeklyAvailability as any)[dayKey];
      if (!day?.isAvailable || !Array.isArray(day.timeSlots) || day.timeSlots.length === 0) {
        continue;
      }
      const ranges = day.timeSlots
        .filter((slot: { startTime?: string; endTime?: string }) => slot?.startTime && slot?.endTime)
        .map((slot: { startTime: string; endTime: string }) => `${slot.startTime}-${slot.endTime}`);
      if (ranges.length > 0) {
        openingHours[openingDay] = ranges;
      }
    }

    return Object.keys(openingHours).length ? openingHours : null;
  }

  private async hasActiveSubscriptionForUser(
    userId: string | Types.ObjectId | undefined,
  ): Promise<boolean> {
    const oid = this.resolveUserObjectId(userId);
    if (!oid) return false;

    const sub = await this.subscriptionModel
      .findOne({
        $or: [{ userId: oid }, { userId: String(oid) }],
        isActive: true,
      })
      .select('subscriptionType')
      .lean()
      .exec();

    if (!sub) return false;
    const type = (sub as any).subscriptionType ?? SubscriptionType.OUTIL;
    return type === SubscriptionType.PLATEFORME || type === SubscriptionType.OUTIL;
  }

  private async formatDomainProfilePublicResponse(domainProfile: DomainProfile): Promise<{
    domainProfile: any;
    location: {
      domainLatitude: number | null;
      domainLongitude: number | null;
      address: string | null;
      city: string | null;
      codePostal: string | null;
    };
  }> {
    const user = domainProfile.userId as any;
    const userId = user?._id || domainProfile.userId;
    const [paymentMethods, availabilityHours, hasActiveSubscription] = await Promise.all([
      this.getPaymentMethodsForUser(userId),
      this.getOpeningHoursFromAvailability(userId),
      this.hasActiveSubscriptionForUser(userId),
    ]);

    // Map services with full URLs; omit inactive / platform-hidden for public platform reads
    const servicesWithFullUrls = domainProfile.services
      .map(service => {
        const serviceObj = service['_doc'] || service;
        return {
          _id: serviceObj._id,
          name: serviceObj.name,
          description: serviceObj.description,
          numberOfPeople: serviceObj.numberOfPeople,
          pricePerPerson: serviceObj.pricePerPerson,
          pricePerChild: serviceObj.pricePerChild ?? 0,
          priceTiersEnabled: serviceObj.priceTiersEnabled === true,
          priceTiers: Array.isArray(serviceObj.priceTiers) ? serviceObj.priceTiers : [],
          timeOfServiceInMinutes: serviceObj.timeOfServiceInMinutes,
          numberOfWinesTasted: serviceObj.numberOfWinesTasted,
          languagesOffered: serviceObj.languagesOffered,
          serviceBannerUrl: this.buildFullMediaUrl(serviceObj.serviceBannerUrl),
          isActive: serviceObj.isActive,
          visibleOnPlatform: serviceObj.visibleOnPlatform !== false,
          bookingRestrictionActive: serviceObj.bookingRestrictionActive,
          bookingRestrictionTime: serviceObj.bookingRestrictionTime,
          multipleBookings: serviceObj.multipleBookings,
          bloqueCreneau: serviceObj.bloqueCreneau !== false,
          hasCustomAvailability: serviceObj.hasCustomAvailability,
          dateAvailability: serviceObj.dateAvailability
        };
      })
      .filter((service) => isPlatformListableService(service));

    return {
      domainProfile: {
        _id: domainProfile._id,
        slug: (domainProfile as any).slug || null,
        userId: user?._id || userId,
        domainDescription: domainProfile.domainDescription || '',
        domainProfilePictureUrl: this.buildFullMediaUrl(domainProfile.domainProfilePictureUrl),
        domainLogoUrl: this.buildFullMediaUrl(domainProfile.domainLogoUrl),
        colorCode: domainProfile.colorCode,
        services: servicesWithFullUrls,
        domainName: user?.domainName,
        siteWeb: user?.siteWeb,
        cepages: domainProfile.cepages || [],
        couleurs: domainProfile.couleurs || [],
        languages: domainProfile.languages || [],
        informationsPratiques: domainProfile.informationsPratiques || [],
        classifications: domainProfile.classifications || [],
        openingHours:
          availabilityHours ?? this.openingHoursToObject(domainProfile.openingHours),
        paymentMethods,
        producer: 'client',
        hasActiveSubscription,
        createdAt: domainProfile.createdAt,
        updatedAt: domainProfile.updatedAt
      },
      location: {
        domainLatitude: user?.domainLatitude || null,
        domainLongitude: user?.domainLongitude || null,
        address: user?.address || null,
        city: user?.city || null,
        codePostal: user?.codePostal || null
      }
    };
  }

  async getPublicDomainProfileById(domainId: string): Promise<{
    domainProfile: any;
    location: {
      domainLatitude: number | null;
      domainLongitude: number | null;
      address: string | null;
      city: string | null;
      codePostal: string | null;
    };
  } | null> {
    try {
      if (!Types.ObjectId.isValid(domainId)) {
        return null;
      }

      const domainObjectId = new Types.ObjectId(domainId);

      // Find domain profile and populate user data
      const domainProfile = await this.domainProfileModel
        .findById(domainObjectId)
        .populate('userId', 'domainName domainLatitude domainLongitude address city codePostal siteWeb')
        .exec();

      if (!domainProfile) {
        // Fallback for non-client domain route: static experience by ID
        const staticExperience = await this.staticExperienceModel.findById(domainObjectId).exec();
        if (!staticExperience) {
          return null;
        }
        return this.formatStaticExperiencePublicResponse(staticExperience);
      }

      return await this.formatDomainProfilePublicResponse(domainProfile);
    } catch (error) {
      console.error('Error in getPublicDomainProfileById:', error);
      return null;
    }
  }

  /**
   * Resolve a public domain/experience profile by its SEO slug.
   * Mirrors getPublicDomainProfileById's dual-lookup (DomainProfile, then
   * StaticExperience) since both collections share the same slug namespace.
   */
  async getPublicDomainProfileBySlug(slug: string): Promise<{
    domainProfile: any;
    location: {
      domainLatitude: number | null;
      domainLongitude: number | null;
      address: string | null;
      city: string | null;
      codePostal: string | null;
    };
  } | null> {
    try {
      if (!slug) return null;

      const domainProfile = await this.domainProfileModel
        .findOne({ slug })
        .populate('userId', 'domainName domainLatitude domainLongitude address city codePostal siteWeb')
        .exec();

      if (domainProfile) {
        return await this.formatDomainProfilePublicResponse(domainProfile);
      }

      const staticExperience = await this.staticExperienceModel.findOne({ slug }).exec();
      if (staticExperience) {
        return this.formatStaticExperiencePublicResponse(staticExperience);
      }

      return null;
    } catch (error) {
      console.error('Error in getPublicDomainProfileBySlug:', error);
      return null;
    }
  }

  /**
   * Add a new service to user's domain profile
   * @param userId - User ID
   * @param serviceData - Service data to add
   * @param files - Uploaded files (serviceBanner)
   * @returns Updated domain profile
   */
  async addService(
    userId: string, 
    serviceData: any,
    files?: { serviceBanner?: Express.Multer.File[] }
  ): Promise<DomainProfile> {
    const userObjectId = new Types.ObjectId(userId);
    
    // Handle service banner file upload
    let serviceBannerUrl = serviceData.serviceBannerUrl;
    
    if (files?.serviceBanner?.[0]) {
      serviceBannerUrl = await this.uploadDomainImageToS3(
        files.serviceBanner[0],
        'domain-profiles/service-banners',
        'photo16x9',
      );
    }
    
    const mappedServiceData = {
      name: serviceData.serviceName,
      description: serviceData.serviceDescription,
      numberOfPeople: serviceData.numberOfPeople,
      pricePerPerson: serviceData.pricePerPerson,
      pricePerChild:
        serviceData.pricePerChild !== undefined && serviceData.pricePerChild !== null
          ? Math.max(0, Number(serviceData.pricePerChild) || 0)
          : 0,
      priceTiersEnabled: serviceData.priceTiersEnabled === true,
      priceTiers:
        serviceData.priceTiersEnabled === true && Array.isArray(serviceData.priceTiers)
          ? serviceData.priceTiers
          : [],
      timeOfServiceInMinutes: serviceData.timeOfServiceInMinutes,
      numberOfWinesTasted: serviceData.numberOfWinesTasted,
      languagesOffered: serviceData.languagesOffered,
      category: serviceData.category || null,
      serviceBannerUrl: serviceBannerUrl,
      isActive: serviceData.isActive !== undefined ? serviceData.isActive : true,
      visibleOnPlatform:
        serviceData.visibleOnPlatform !== undefined ? serviceData.visibleOnPlatform : true,
      bookingRestrictionActive: true,
      bookingRestrictionTime: 'last_minute',
      bloqueCreneau: true,
    };
    
    const domainProfile = await this.domainProfileModel.findOneAndUpdate(
      { userId: userObjectId },
      { $push: { services: mappedServiceData } },
      { new: true, upsert: true }
    ).populate('userId', 'firstName lastName email domainName').exec();

    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    return domainProfile;
  }

  /**
   * Get all services for user's domain profile
   * @param userId - User ID
   * @returns Array of services
   */
  async getServices(userId: string): Promise<any[]> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel
      .findOne({ userId: userObjectId })
      .exec();

    const services = domainProfile?.services || [];
    console.log('Retrieved services from database:', JSON.stringify(services, null, 2));
    
    // Map database fields back to API format
    return services.map(service => ({
      _id: (service as any)._id,
      serviceName: service.name,
      serviceDescription: service.description,
      numberOfPeople: service.numberOfPeople,
      pricePerPerson: service.pricePerPerson,
      pricePerChild: (service as any).pricePerChild ?? 0,
      priceTiersEnabled: (service as any).priceTiersEnabled === true,
      priceTiers: Array.isArray((service as any).priceTiers) ? (service as any).priceTiers : [],
      timeOfServiceInMinutes: service.timeOfServiceInMinutes,
      numberOfWinesTasted: service.numberOfWinesTasted,
      languagesOffered: service.languagesOffered,
      category: service.category,
      serviceBannerUrl: service.serviceBannerUrl,
      isActive: service.isActive,
      visibleOnPlatform: (service as any).visibleOnPlatform !== false,
      stripeEnabled: (service as any).stripeEnabled ?? true,
      depositEnabled: (service as any).depositEnabled ?? false,
      depositPercent: (service as any).depositPercent,
      // New booking settings fields
      bookingRestrictionActive: (service as any).bookingRestrictionActive ?? true,
      bookingRestrictionTime: (service as any).bookingRestrictionTime ?? 'last_minute',
      multipleBookings: (service as any).multipleBookings ?? false,
      bloqueCreneau: (service as any).bloqueCreneau !== false,
      hasCustomAvailability: (service as any).hasCustomAvailability ?? false,
      dateAvailability: (service as any).dateAvailability ?? []
    }));
  }

  /**
   * Update a service by index
   * @param userId - User ID
   * @param serviceIndex - Index of the service to update
   * @param updateData - Update data
   * @param files - Uploaded files (serviceBanner)
   * @returns Updated domain profile
   */
  async updateService(
    userId: string, 
    serviceIndex: number, 
    updateData: any,
    files?: { serviceBanner?: Express.Multer.File[] }
  ): Promise<DomainProfile> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel.findOne({ userId: userObjectId });
    
    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    if (serviceIndex >= domainProfile.services.length || serviceIndex < 0) {
      throw new NotFoundException('Service not found at the specified index');
    }

    console.log('Update data before mapping:', JSON.stringify(updateData, null, 2));

    // Handle service banner file upload
    let serviceBannerUrl = updateData.serviceBannerUrl;
    
    if (files?.serviceBanner?.[0]) {
      // Clean up old service banner file if exists
      const existingService = domainProfile.services[serviceIndex];
      if (existingService.serviceBannerUrl) {
        await this.deleteFile(existingService.serviceBannerUrl);
      }
      serviceBannerUrl = await this.uploadDomainImageToS3(
        files.serviceBanner[0],
        'domain-profiles/service-banners',
        'photo16x9',
      );
    }

    // Map API fields to database schema fields
    const mappedUpdateData: any = {};
    
    if (updateData.serviceName !== undefined) {
      mappedUpdateData.name = updateData.serviceName;
    }
    if (updateData.serviceDescription !== undefined) {
      mappedUpdateData.description = updateData.serviceDescription;
    }
    if (updateData.numberOfPeople !== undefined) {
      mappedUpdateData.numberOfPeople = updateData.numberOfPeople;
    }
    if (updateData.pricePerPerson !== undefined) {
      mappedUpdateData.pricePerPerson = updateData.pricePerPerson;
    }
    if (updateData.pricePerChild !== undefined) {
      mappedUpdateData.pricePerChild = Math.max(0, Number(updateData.pricePerChild) || 0);
    }
    if (updateData.priceTiersEnabled !== undefined) {
      mappedUpdateData.priceTiersEnabled = updateData.priceTiersEnabled === true;
      if (!mappedUpdateData.priceTiersEnabled) {
        mappedUpdateData.priceTiers = [];
      }
    }
    if (updateData.priceTiers !== undefined) {
      mappedUpdateData.priceTiers = Array.isArray(updateData.priceTiers)
        ? updateData.priceTiers
        : [];
    }
    if (updateData.timeOfServiceInMinutes !== undefined) {
      mappedUpdateData.timeOfServiceInMinutes = updateData.timeOfServiceInMinutes;
    }
    if (updateData.numberOfWinesTasted !== undefined) {
      mappedUpdateData.numberOfWinesTasted = updateData.numberOfWinesTasted;
    }
    if (updateData.languagesOffered !== undefined) {
      mappedUpdateData.languagesOffered = updateData.languagesOffered;
    }
    if (updateData.category !== undefined) {
      mappedUpdateData.category = updateData.category;
    }
    if (serviceBannerUrl !== undefined) {
      mappedUpdateData.serviceBannerUrl = serviceBannerUrl;
    }
    if (updateData.isActive !== undefined) {
      mappedUpdateData.isActive = updateData.isActive;
    }
    if (updateData.visibleOnPlatform !== undefined) {
      mappedUpdateData.visibleOnPlatform = updateData.visibleOnPlatform;
    }

    console.log('Mapped update data for database:', JSON.stringify(mappedUpdateData, null, 2));

    // Update the service at the specified index
    Object.assign(domainProfile.services[serviceIndex], mappedUpdateData);
    
    await domainProfile.save();
    
    const updatedProfile = await this.domainProfileModel
      .findById(domainProfile._id)
      .populate('userId', 'firstName lastName email domainName')
      .exec();

    if (!updatedProfile) {
      throw new NotFoundException('Failed to retrieve updated domain profile');
    }

    return updatedProfile;
  }

  /**
   * Delete a service by index
   * @param userId - User ID
   * @param serviceIndex - Index of the service to delete
   */
  async deleteService(userId: string, serviceIndex: number): Promise<void> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel.findOne({ userId: userObjectId });
    
    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    if (serviceIndex >= domainProfile.services.length || serviceIndex < 0) {
      throw new NotFoundException('Service not found at the specified index');
    }

    // Clean up service banner file if exists before deleting the service
    const serviceToDelete = domainProfile.services[serviceIndex];
    if (serviceToDelete.serviceBannerUrl) {
      await this.deleteFile(serviceToDelete.serviceBannerUrl);
    }

    // Remove the service at the specified index
    domainProfile.services.splice(serviceIndex, 1);
    
    await domainProfile.save();
  }

  /**
   * Toggle service active status
   * @param userId - User ID
   * @param serviceIndex - Index of the service to toggle
   * @returns Updated domain profile
   */
  async toggleServiceActive(userId: string, serviceIndex: number): Promise<DomainProfile> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel.findOne({ userId: userObjectId });
    
    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    if (serviceIndex >= domainProfile.services.length || serviceIndex < 0) {
      throw new NotFoundException('Service not found at the specified index');
    }

    // Toggle the isActive status
    domainProfile.services[serviceIndex].isActive = !domainProfile.services[serviceIndex].isActive;
    
    await domainProfile.save();
    
    const updatedProfile = await this.domainProfileModel
      .findById(domainProfile._id)
      .populate('userId', 'firstName lastName email domainName')
      .exec();

    if (!updatedProfile) {
      throw new NotFoundException('Failed to retrieve updated domain profile');
    }

    return updatedProfile;
  }

  async toggleServicePlatformVisibility(userId: string, serviceIndex: number): Promise<DomainProfile> {
    const userObjectId = new Types.ObjectId(userId);

    const domainProfile = await this.domainProfileModel.findOne({ userId: userObjectId });

    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    if (serviceIndex >= domainProfile.services.length || serviceIndex < 0) {
      throw new NotFoundException('Service not found at the specified index');
    }

    const current = domainProfile.services[serviceIndex].visibleOnPlatform !== false;
    domainProfile.services[serviceIndex].visibleOnPlatform = !current;

    await domainProfile.save();

    const updatedProfile = await this.domainProfileModel
      .findById(domainProfile._id)
      .populate('userId', 'firstName lastName email domainName')
      .exec();

    if (!updatedProfile) {
      throw new NotFoundException('Failed to retrieve updated domain profile');
    }

    return updatedProfile;
  }

  /**
   * Update service booking settings
   * @param userId - User ID
   * @param serviceId - Service ID within the domain profile
   * @param bookingSettings - Booking restriction and availability settings
   * @returns Updated domain profile
   */
  async updateServiceBookingSettings(
    userId: string, 
    serviceId: string, 
    bookingSettings: {
      bookingRestrictionActive?: boolean;
      bookingRestrictionTime?: string;
      multipleBookings?: boolean;
      bloqueCreneau?: boolean;
      hasCustomAvailability?: boolean;
      stripeEnabled?: boolean;
      depositEnabled?: boolean;
      depositPercent?: number | null;
      dateAvailability?: Array<{
        date: Date;
        enabled: boolean;
        morningEnabled: boolean;
        morningFrom: string;
        morningTo: string;
        afternoonEnabled: boolean;
        afternoonFrom: string;
        afternoonTo: string;
      }>;
    }
  ): Promise<DomainProfile> {
    const userObjectId = new Types.ObjectId(userId);
    
    const domainProfile = await this.domainProfileModel.findOne({ userId: userObjectId });
    
    if (!domainProfile) {
      throw new NotFoundException('Domain profile not found');
    }

    // Find the service by its _id
    const serviceIndex = domainProfile.services.findIndex(
      service => (service as any)._id.toString() === serviceId
    );

    if (serviceIndex === -1) {
      throw new NotFoundException('Service not found with the provided ID');
    }

    // Update only the provided booking settings
    const service = domainProfile.services[serviceIndex] as any;
    
    service.bookingRestrictionActive = true;
    if (bookingSettings.bookingRestrictionTime !== undefined) {
      service.bookingRestrictionTime = bookingSettings.bookingRestrictionTime;
    }
    if (bookingSettings.multipleBookings !== undefined) {
      service.multipleBookings = bookingSettings.multipleBookings;
    }
    if (bookingSettings.bloqueCreneau !== undefined) {
      service.bloqueCreneau = bookingSettings.bloqueCreneau;
    }
    if (bookingSettings.hasCustomAvailability !== undefined) {
      service.hasCustomAvailability = bookingSettings.hasCustomAvailability;
    }
    if (bookingSettings.dateAvailability !== undefined) {
      service.dateAvailability = bookingSettings.dateAvailability;
    }
    if (bookingSettings.stripeEnabled !== undefined) {
      service.stripeEnabled = bookingSettings.stripeEnabled;
    }
    if (bookingSettings.depositEnabled !== undefined) {
      service.depositEnabled = bookingSettings.depositEnabled;
      if (!bookingSettings.depositEnabled) {
        service.depositPercent = undefined;
      }
    }
    if (bookingSettings.depositPercent !== undefined) {
      if (bookingSettings.depositPercent === null) {
        service.depositPercent = undefined;
      } else {
        const pct = Math.round(Number(bookingSettings.depositPercent));
        if (Number.isNaN(pct) || pct < 10 || pct > 100) {
          throw new BadRequestException('depositPercent must be between 10 and 100');
        }
        service.depositPercent = pct;
      }
    }

    await domainProfile.save();
    
    const updatedProfile = await this.domainProfileModel
      .findById(domainProfile._id)
      .populate('userId', 'firstName lastName email domainName')
      .exec();

    if (!updatedProfile) {
      throw new NotFoundException('Failed to retrieve updated domain profile');
    }

    return updatedProfile;
  }

  /**
   * Delete a file from the server
   * @param filePath - The file path to delete (relative URL like /uploads/domain-profiles/filename.jpg)
   */
  private async deleteFile(filePath: string): Promise<void> {
    try {
      if (!filePath) return;

      // Delete from S3 if it's an S3 URL
      if (filePath.includes('.amazonaws.com/')) {
        const key = this.extractS3KeyFromUrl(filePath);
        await this.s3Service.deleteFile(key);
        return;
      }

      // Skip external non-S3 URLs
      if (filePath.startsWith('http://') || filePath.startsWith('https://')) {
        return;
      }

      // Convert relative URL to absolute file path
      const absolutePath = join(process.cwd(), filePath.replace(/^\//, ''));
      await fs.unlink(absolutePath);
      console.log(`Deleted file: ${absolutePath}`);
    } catch (error) {
      console.warn(`Failed to delete file ${filePath}:`, error.message);
    }
  }

  private async uploadDomainImageToS3(
    file: Express.Multer.File,
    folder: string,
    preset: ImagePreset,
  ): Promise<string> {
    try {
      const transformed = await this.imageTransform.transform(file, preset);
      const key = `${folder}/${uuidv4()}.webp`;
      const { url } = await this.s3Service.uploadFileByKey(
        key,
        transformed.buffer,
        transformed.contentType,
      );
      return url;
    } finally {
      // Best effort cleanup for disk storage temp file
      if (file.path) {
        try {
          await fs.unlink(file.path);
        } catch {
          // no-op
        }
      }
    }
  }

  private extractS3KeyFromUrl(url: string): string {
    const urlParts = url.split('.amazonaws.com/');
    return urlParts[1] || url;
  }

  /**
   * Get all public services with pagination and optional category filtering
   */
  async getAllServicesPublic(page: number = 1, limit: number = 10, categoryIds?: string[]): Promise<{
    services: any[];
    pagination: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
    };
  }> {
    const skip = (page - 1) * limit;
    const backendUrl = this.configService.get<string>('BACKEND_URL') || '';
    const buildFullUrl = (url?: string | null): string | null => {
      if (!url) return null;
      if (url.startsWith('http://') || url.startsWith('https://')) return url;
      return `${backendUrl}${url}`;
    };

    // Get all domain profiles with services
    const domainProfiles = await this.domainProfileModel
      .find({ 'services.0': { $exists: true } }) // Only profiles with at least one service
      .populate('userId', 'firstName lastName email domainName domainLatitude domainLongitude address city codePostal region')
      .exec();

    // Flatten all services with their domain information
    const allServices: any[] = [];
    for (const profile of domainProfiles) {
      const user = profile.userId as any;
      const profileDoc = profile.toObject();
      
      for (const service of profileDoc.services as any[]) {
        allServices.push({
          serviceId: service._id,
          serviceName: service.name,
          serviceDescription: service.description,
          numberOfPeople: service.numberOfPeople,
          pricePerPerson: service.pricePerPerson,
          pricePerChild: service.pricePerChild ?? 0,
          priceTiersEnabled: service.priceTiersEnabled === true,
          priceTiers: Array.isArray(service.priceTiers) ? service.priceTiers : [],
          timeOfServiceInMinutes: service.timeOfServiceInMinutes,
          numberOfWinesTasted: service.numberOfWinesTasted,
          languagesOffered: service.languagesOffered,
          serviceBannerUrl: buildFullUrl(service.serviceBannerUrl),
          isActive: service.isActive,
          visibleOnPlatform: service.visibleOnPlatform !== false,
          category: service.category,
          domain: {
            domainId: profile._id,
            slug: profileDoc.slug || null,
            userId: user?._id || null,
            domainName: user?.domainName || null,
            domainDescription: profileDoc.domainDescription,
            colorCode: profileDoc.colorCode,
            domainProfilePictureUrl: buildFullUrl(profileDoc.domainProfilePictureUrl),
            domainLogoUrl: buildFullUrl(profileDoc.domainLogoUrl),
            location: {
              domainLatitude: user?.domainLatitude || null,
              domainLongitude: user?.domainLongitude || null,
              address: user?.address || null,
              city: user?.city || null,
              codePostal: user?.codePostal || null,
              region: user?.region || null,
            }
          }
        });
      }
    }

    // Filter only platform-listable services (active + visible on platform)
    let activeServices = allServices.filter((s) => isPlatformListableService(s));

    // Filter by categories if provided
    if (categoryIds && categoryIds.length > 0) {
      activeServices = activeServices.filter(s => 
        s.category && categoryIds.includes(s.category)
      );
    }

    // Calculate pagination
    const total = activeServices.length;
    const totalPages = Math.ceil(total / limit);
    const paginatedServices = activeServices.slice(skip, skip + limit);

    return {
      services: paginatedServices,
      pagination: {
        total,
        page,
        limit,
        totalPages
      }
    };
  }

  /**
   * Migration: set stripeEnabled = false on every service sub-document
   * that does not yet have the field defined in the database.
   */
  async backfillStripeEnabled(): Promise<{ matched: number; modified: number }> {
    const result = await (this.domainProfileModel as any).updateMany(
      { 'services.stripeEnabled': { $exists: false } },
      { $set: { 'services.$[elem].stripeEnabled': false } },
      { arrayFilters: [{ 'elem.stripeEnabled': { $exists: false } }], multi: true },
    );
    return {
      matched: result.matchedCount ?? result.n ?? 0,
      modified: result.modifiedCount ?? result.nModified ?? 0,
    };
  }
}
