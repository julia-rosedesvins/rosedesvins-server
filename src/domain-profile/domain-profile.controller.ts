import {
  Controller,
  Post,
  Get,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Request,
  HttpStatus,
  HttpException,
  UseInterceptors,
  UploadedFiles,
  Query,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiResponse, ApiOperation, ApiBearerAuth, ApiConsumes, ApiBody } from '@nestjs/swagger';
import { UserGuard } from '../guards/user.guard';
import { DomainProfileService } from './domain-profile.service';
import { z } from 'zod';
import { domainProfileImageOptions } from '../common/multer.config';
import { CreateOrUpdateDomainProfileSchema, CreateOrUpdateDomainProfileDto } from '../validators/domain-profile.validators';
import { ServiceSchema, UpdateServiceSchema } from '../validators/service.validators';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';
import { CurrentUser } from 'src/decorators/current-user.decorator';

@ApiTags('Domain Profiles')
@Controller('domain-profile')
export class DomainProfileController {
  constructor(private readonly domainProfileService: DomainProfileService) {}

  /**
   * Helper method to parse array data from FormData
   */
  private parseArrayFromFormData(data: any, key: string): string[] {
    // Handle array sent as key[] format
    if (data[`${key}[]`]) {
      return Array.isArray(data[`${key}[]`]) ? data[`${key}[]`] : [data[`${key}[]`]];
    }
    // Handle direct array
    if (Array.isArray(data[key])) {
      return data[key];
    }
    // Handle single value
    if (data[key]) {
      return [data[key]];
    }
    return [];
  }

  @Post('create-or-update')
  @UseGuards(UserGuard)
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'domainProfilePicture', maxCount: 1 },
    { name: 'domainLogo', maxCount: 1 }
  ], domainProfileImageOptions))
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Create or update domain profile for current user with file uploads' })
  @ApiBody({
    description: 'Domain profile data with optional file uploads',
    schema: {
      type: 'object',
      properties: {
        domainName: { type: 'string', minLength: 2, maxLength: 100 },
        domainDescription: { type: 'string', minLength: 10, maxLength: 2000 },
        domainType: { type: 'string', maxLength: 100 },
        domainTag: { type: 'string', maxLength: 100 },
        domainColor: { type: 'string', pattern: '^#[0-9A-Fa-f]{6}$' },
        domainProfilePicture: {
          type: 'string',
          format: 'binary',
          description: 'Domain profile picture file (JPEG, PNG, GIF, WebP, HEIC, max 800KB)'
        },
        domainLogo: {
          type: 'string',
          format: 'binary',
          description: 'Domain logo file (JPEG, PNG, GIF, WebP, HEIC, max 800KB)'
        }
      }
    }
  })
  async createOrUpdateDomainProfile(
    @Body() body: any,
    @UploadedFiles() files: { domainProfilePicture?: Express.Multer.File[], domainLogo?: Express.Multer.File[] },
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: {
      domainProfile: any;
      isNew: boolean;
    };
  }> {
    try {
      const userId = user.sub;

      // Files are already organized by FileFieldsInterceptor
      const organizedFiles = {
        domainProfilePicture: files?.domainProfilePicture,
        domainLogo: files?.domainLogo
      };

      // Prepare data for validation and service (exclude services from main validation)
      let openingHours: Record<string, string[]> | undefined;
      if (body.openingHours) {
        try {
          const parsed =
            typeof body.openingHours === 'string'
              ? JSON.parse(body.openingHours)
              : body.openingHours;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            openingHours = Object.fromEntries(
              Object.entries(parsed as Record<string, unknown>).filter(
                (entry): entry is [string, string[]] => Array.isArray(entry[1]),
              ),
            );
          }
        } catch {
          openingHours = undefined;
        }
      }

      const hasArrayField = (key: string) =>
        body[key] !== undefined || body[`${key}[]`] !== undefined;

      const domainProfileData = {
        domainName: body.domainName,
        domainDescription: body.domainDescription,
        domainType: body.domainType,
        domainTag: body.domainTag,
        domainColor: body.domainColor,
        ...(hasArrayField('cepages') && { cepages: this.parseArrayFromFormData(body, 'cepages') }),
        ...(hasArrayField('couleurs') && { couleurs: this.parseArrayFromFormData(body, 'couleurs') }),
        ...(hasArrayField('languages') && { languages: this.parseArrayFromFormData(body, 'languages') }),
        ...(hasArrayField('informationsPratiques') && {
          informationsPratiques: this.parseArrayFromFormData(body, 'informationsPratiques'),
        }),
        ...(hasArrayField('classifications') && {
          classifications: this.parseArrayFromFormData(body, 'classifications'),
        }),
        ...(openingHours !== undefined && { openingHours }),
        // Remove services from here as they'll be managed separately
      };

      // Validate the data (excluding files)
      const validatedData = CreateOrUpdateDomainProfileSchema.parse(domainProfileData);

      const result = await this.domainProfileService.createOrUpdateDomainProfile(
        userId,
        validatedData,
        organizedFiles
      );

      return {
        success: true,
        message: result.isNew ? 'Domain profile created successfully' : 'Domain profile updated successfully',
        data: result
      };
    } catch (error) {
      console.error('Error creating/updating domain profile:', error);
      if (error.name === 'ZodError') {
        throw new HttpException({
          success: false,
          message: 'Validation failed',
          errors: error.errors?.map(err => ({
            field: err.path?.join('.') || 'unknown',
            message: err.message,
            value: err.input
          })) || []
        }, HttpStatus.BAD_REQUEST);
      }
      throw error;
    }
  }

  @Get('me')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user domain profile with domain name' })
  async getCurrentUserDomainProfile(
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;
      const domainProfile = await this.domainProfileService.getCurrentUserDomainProfile(userId);

      if (!domainProfile) {
        return {
          success: true,
          message: 'No domain profile found for current user',
          data: null
        };
      }

      return {
        success: true,
        message: 'Domain profile retrieved successfully',
        data: domainProfile
      };
    } catch (error) {
      console.error('Error retrieving domain profile:', error);
      throw error;
    }
  }

  @Get('public/services/all')
  @ApiOperation({ summary: 'Get all services with pagination (Public)' })
  @ApiResponse({ 
    status: 200, 
    description: 'Services retrieved successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
        data: {
          type: 'object',
          properties: {
            services: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  serviceId: { type: 'string' },
                  serviceName: { type: 'string' },
                  serviceDescription: { type: 'string' },
                  numberOfPeople: { type: 'string' },
                  pricePerPerson: { type: 'number' },
                  timeOfServiceInMinutes: { type: 'number' },
                  numberOfWinesTasted: { type: 'number' },
                  languagesOffered: { type: 'array', items: { type: 'string' } },
                  serviceBannerUrl: { type: 'string', nullable: true },
                  isActive: { type: 'boolean' },
                  domain: {
                    type: 'object',
                    properties: {
                      domainId: { type: 'string' },
                      userId: { type: 'string' },
                      domainName: { type: 'string', nullable: true },
                      domainDescription: { type: 'string' },
                      colorCode: { type: 'string' },
                      domainProfilePictureUrl: { type: 'string', nullable: true },
                      domainLogoUrl: { type: 'string', nullable: true },
                      location: {
                        type: 'object',
                        properties: {
                          domainLatitude: { type: 'number', nullable: true },
                          domainLongitude: { type: 'number', nullable: true },
                          address: { type: 'string', nullable: true },
                          city: { type: 'string', nullable: true },
                          codePostal: { type: 'string', nullable: true },
                          region: { type: 'string', nullable: true }
                        }
                      }
                    }
                  }
                }
              }
            },
            pagination: {
              type: 'object',
              properties: {
                total: { type: 'number' },
                page: { type: 'number' },
                limit: { type: 'number' },
                totalPages: { type: 'number' }
              }
            }
          }
        }
      }
    }
  })
  async getAllServicesPublic(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('categories') categories?: string
  ): Promise<{
    success: boolean;
    message: string;
    data: {
      services: any[];
      pagination: {
        total: number;
        page: number;
        limit: number;
        totalPages: number;
      };
    };
  }> {
    try {
      const pageNum = page ? parseInt(page, 10) : 1;
      const limitNum = limit ? parseInt(limit, 10) : 10;
      const categoryIds = categories ? categories.split(',') : undefined;

      // Validate pagination parameters
      if (pageNum < 1 || limitNum < 1 || limitNum > 100) {
        throw new HttpException(
          'Invalid pagination parameters. Page must be >= 1, limit must be between 1 and 100',
          HttpStatus.BAD_REQUEST
        );
      }

      const result = await this.domainProfileService.getAllServicesPublic(pageNum, limitNum, categoryIds);

      return {
        success: true,
        message: 'Services retrieved successfully',
        data: result
      };
    } catch (error) {
      console.error('Error retrieving services:', error);
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Get('public/by-slug/:slug')
  @ApiOperation({
    summary: 'Get domain/experience profile by SEO slug with location data (Public)',
    description:
      'Resolves a public domain profile or static experience by its clean SEO slug (the last path segment of ' +
      '/experience/{regionSlug}/{domainSlug}). Tries DomainProfile first, then falls back to StaticExperience, ' +
      'since both share the same slug namespace.',
  })
  @ApiResponse({ status: 200, description: 'Domain profile retrieved successfully' })
  @ApiResponse({ status: 404, description: 'No domain profile or static experience found for this slug' })
  async getPublicDomainProfileBySlug(
    @Param('slug') slug: string
  ): Promise<{
    success: boolean;
    message: string;
    data: {
      domainProfile: any;
      location: {
        domainLatitude: number | null;
        domainLongitude: number | null;
        address: string | null;
        city: string | null;
        codePostal: string | null;
      };
    } | null;
  }> {
    try {
      const result = await this.domainProfileService.getPublicDomainProfileBySlug(slug);

      if (!result) {
        throw new HttpException('Domain profile not found', HttpStatus.NOT_FOUND);
      }

      return {
        success: true,
        message: 'Domain profile retrieved successfully',
        data: result
      };
    } catch (error) {
      if (error instanceof HttpException) {
        if (error.getStatus() !== HttpStatus.NOT_FOUND) {
          console.error('Error retrieving public domain profile by slug:', error);
        }
        throw error;
      }
      console.error('Error retrieving public domain profile by slug:', error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  @Get('public/:domainId')
  @ApiOperation({ summary: 'Get domain profile by ID with location data (Public)' })

  @ApiResponse({ 
    status: 200, 
    description: 'Domain profile retrieved successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        message: { type: 'string' },
        data: {
          type: 'object',
          properties: {
            domainProfile: { type: 'object' },
            location: {
              type: 'object',
              properties: {
                domainLatitude: { type: 'number', nullable: true },
                domainLongitude: { type: 'number', nullable: true },
                address: { type: 'string', nullable: true },
                city: { type: 'string', nullable: true },
                codePostal: { type: 'string', nullable: true }
              }
            }
          }
        }
      }
    }
  })
  async getPublicDomainProfile(
    @Param('domainId') domainId: string
  ): Promise<{
    success: boolean;
    message: string;
    data: {
      domainProfile: any;
      location: {
        domainLatitude: number | null;
        domainLongitude: number | null;
        address: string | null;
        city: string | null;
        codePostal: string | null;
      };
    } | null;
  }> {
    try {
      const result = await this.domainProfileService.getPublicDomainProfileById(domainId);

      if (!result) {
        throw new HttpException('Domain profile not found', HttpStatus.NOT_FOUND);
      }

      return {
        success: true,
        message: 'Domain profile retrieved successfully',
        data: result
      };
    } catch (error) {
      if (error instanceof HttpException) {
        if (error.getStatus() !== HttpStatus.NOT_FOUND) {
          console.error('Error retrieving public domain profile:', error);
        }
        throw error;
      }
      console.error('Error retrieving public domain profile:', error);
      throw new HttpException('Internal server error', HttpStatus.INTERNAL_SERVER_ERROR);
    }
  }

  // Service Management Endpoints
  @Post('services/add')
  @UseGuards(UserGuard)
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'serviceBanner', maxCount: 1 }
  ], domainProfileImageOptions))
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Add a new service to domain profile with optional banner upload' })
  @ApiBody({
    description: 'Service data with optional banner file',
    schema: {
      type: 'object',
      properties: {
        serviceName: { type: 'string', minLength: 2, maxLength: 200 },
        serviceDescription: { type: 'string', minLength: 10, maxLength: 2000 },
        numberOfPeople: { type: 'string', pattern: '^[0-9]+(\\-[0-9]+)?$', description: 'Number of people (e.g., "1", "2-8", "10")' },
        pricePerPerson: { type: 'number', minimum: 0 },
        timeOfServiceInMinutes: { type: 'number', minimum: 1 },
        numberOfWinesTasted: { type: 'number', minimum: 0 },
        languagesOffered: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10
        },
        isActive: { type: 'boolean', default: true },
        visibleOnPlatform: { type: 'boolean', default: true },
        serviceBanner: {
          type: 'string',
          format: 'binary',
          description: 'Service banner image file'
        }
      }
    }
  })
  async addService(
    @Body() serviceData: any,
    @UploadedFiles() files: { serviceBanner?: Express.Multer.File[] },
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;

      // Parse numeric fields from FormData strings
      let priceTiers: Array<{ upTo: number; pricePerPerson: number }> | undefined;
      if (serviceData.priceTiers) {
        try {
          priceTiers =
            typeof serviceData.priceTiers === 'string'
              ? JSON.parse(serviceData.priceTiers)
              : serviceData.priceTiers;
        } catch {
          priceTiers = undefined;
        }
      }

      const parsedServiceData = {
        ...serviceData,
        numberOfPeople: serviceData.numberOfPeople,
        pricePerPerson: parseFloat(serviceData.pricePerPerson),
        pricePerChild:
          serviceData.pricePerChild !== undefined &&
          serviceData.pricePerChild !== null &&
          serviceData.pricePerChild !== ''
            ? parseFloat(serviceData.pricePerChild)
            : 0,
        priceTiersEnabled:
          serviceData.priceTiersEnabled === 'true' || serviceData.priceTiersEnabled === true,
        ...(priceTiers !== undefined && { priceTiers }),
        timeOfServiceInMinutes: parseInt(serviceData.timeOfServiceInMinutes),
        numberOfWinesTasted: parseInt(serviceData.numberOfWinesTasted),
        isActive: serviceData.isActive === 'true' || serviceData.isActive === true,
        visibleOnPlatform:
          serviceData.visibleOnPlatform === undefined
            ? true
            : serviceData.visibleOnPlatform === 'true' || serviceData.visibleOnPlatform === true,
        languagesOffered: this.parseArrayFromFormData(serviceData, 'languagesOffered'),
        category: serviceData.category || undefined
      };

      const validatedService = ServiceSchema.parse(parsedServiceData);

      const result = await this.domainProfileService.addService(userId, validatedService, files);

      return {
        success: true,
        message: 'Service added successfully',
        data: result
      };
    } catch (error) {
      if (error.name === 'ZodError') {
        throw new HttpException({
          success: false,
          message: 'Service validation failed',
          errors: error.errors?.map(err => ({
            field: err.path?.join('.') || 'unknown',
            message: err.message,
            value: err.input
          })) || []
        }, HttpStatus.BAD_REQUEST);
      }
      throw error;
    }
  }

  @Get('services')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get all services for current user domain profile' })
  async getServices(
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any[];
  }> {
    try {
      const userId = user.sub;
      const services = await this.domainProfileService.getServices(userId);

      return {
        success: true,
        message: 'Services retrieved successfully',
        data: services
      };
    } catch (error) {
      console.error('Error retrieving services:', error);
      throw error;
    }
  }

  @Put('services/:serviceIndex')
  @UseGuards(UserGuard)
  @UseInterceptors(FileFieldsInterceptor([
    { name: 'serviceBanner', maxCount: 1 }
  ], domainProfileImageOptions))
  @ApiBearerAuth()
  @ApiConsumes('multipart/form-data')
  @ApiOperation({ summary: 'Update a service by index with optional banner upload' })
  @ApiBody({
    description: 'Updated service data with optional banner file',
    schema: {
      type: 'object',
      properties: {
        serviceName: { type: 'string', minLength: 2, maxLength: 100 },
        serviceDescription: { type: 'string', minLength: 10, maxLength: 1000 },
        numberOfPeople: { type: 'string', pattern: '^[0-9]+(\\-[0-9]+)?$', description: 'Number of people (e.g., "1", "2-8", "10")' },
        pricePerPerson: { type: 'number', minimum: 0, maximum: 10000 },
        timeOfServiceInMinutes: { type: 'integer', minimum: 15, maximum: 1440 },
        numberOfWinesTasted: { type: 'integer', minimum: 0 },
        languagesOffered: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10
        },
        isActive: { type: 'boolean' },
        visibleOnPlatform: { type: 'boolean' },
        serviceBanner: {
          type: 'string',
          format: 'binary',
          description: 'Service banner image file'
        }
      }
    }
  })
  async updateService(
    @Param('serviceIndex') serviceIndex: string,
    @Body() serviceData: any,
    @UploadedFiles() files: { serviceBanner?: Express.Multer.File[] },
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;
      const index = parseInt(serviceIndex);
      
      if (isNaN(index) || index < 0) {
        throw new HttpException('Invalid service index', HttpStatus.BAD_REQUEST);
      }

      let priceTiers: Array<{ upTo: number; pricePerPerson: number }> | undefined;
      if (serviceData.priceTiers !== undefined) {
        try {
          priceTiers =
            typeof serviceData.priceTiers === 'string'
              ? JSON.parse(serviceData.priceTiers)
              : serviceData.priceTiers;
        } catch {
          priceTiers = [];
        }
      }

      // Parse numeric fields from FormData strings
      const parsedServiceData = {
        ...serviceData,
        numberOfPeople: serviceData.numberOfPeople || undefined,
        pricePerPerson: serviceData.pricePerPerson ? parseFloat(serviceData.pricePerPerson) : undefined,
        pricePerChild:
          serviceData.pricePerChild !== undefined &&
          serviceData.pricePerChild !== null &&
          serviceData.pricePerChild !== ''
            ? parseFloat(serviceData.pricePerChild)
            : undefined,
        ...(serviceData.priceTiersEnabled !== undefined && {
          priceTiersEnabled:
            serviceData.priceTiersEnabled === 'true' || serviceData.priceTiersEnabled === true,
        }),
        ...(priceTiers !== undefined && { priceTiers }),
        timeOfServiceInMinutes: serviceData.timeOfServiceInMinutes ? parseInt(serviceData.timeOfServiceInMinutes) : undefined,
        numberOfWinesTasted: serviceData.numberOfWinesTasted ? parseInt(serviceData.numberOfWinesTasted) : undefined,
        category: serviceData.category || undefined,
        isActive: serviceData.isActive !== undefined ? (serviceData.isActive === 'true' || serviceData.isActive === true) : undefined,
        visibleOnPlatform:
          serviceData.visibleOnPlatform !== undefined
            ? serviceData.visibleOnPlatform === 'true' || serviceData.visibleOnPlatform === true
            : undefined,
        languagesOffered: serviceData.languagesOffered || serviceData['languagesOffered[]'] 
          ? this.parseArrayFromFormData(serviceData, 'languagesOffered') 
          : undefined
      };

      // Remove undefined values
      Object.keys(parsedServiceData).forEach(key => 
        parsedServiceData[key] === undefined && delete parsedServiceData[key]
      );

      // Validate service data using the imported UpdateServiceSchema
      const validatedService = UpdateServiceSchema.parse(parsedServiceData);

      console.log('Validated update service data:', JSON.stringify(validatedService, null, 2));
      const result = await this.domainProfileService.updateService(userId, index, validatedService, files);

      return {
        success: true,
        message: 'Service updated successfully',
        data: result
      };
    } catch (error) {
      console.error('Error updating service:', error);
      if (error.name === 'ZodError') {
        throw new HttpException({
          success: false,
          message: 'Service validation failed',
          errors: error.errors?.map(err => ({
            field: err.path?.join('.') || 'unknown',
            message: err.message,
            value: err.input
          })) || []
        }, HttpStatus.BAD_REQUEST);
      }
      throw error;
    }
  }

  @Delete('services/:serviceIndex')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete a service by index' })
  async deleteService(
    @Param('serviceIndex') serviceIndex: string,
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
  }> {
    try {
      const userId = user.sub;
      const index = parseInt(serviceIndex);
      
      if (isNaN(index) || index < 0) {
        throw new HttpException('Invalid service index', HttpStatus.BAD_REQUEST);
      }

      await this.domainProfileService.deleteService(userId, index);

      return {
        success: true,
        message: 'Service deleted successfully'
      };
    } catch (error) {
      console.error('Error deleting service:', error);
      throw error;
    }
  }

  @Put('services/:serviceIndex/toggle-active')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Toggle service active status' })
  async toggleServiceActive(
    @Param('serviceIndex') serviceIndex: string,
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;
      const index = parseInt(serviceIndex);
      
      if (isNaN(index) || index < 0) {
        throw new HttpException('Invalid service index', HttpStatus.BAD_REQUEST);
      }

      const result = await this.domainProfileService.toggleServiceActive(userId, index);

      return {
        success: true,
        message: 'Service status updated successfully',
        data: result
      };
    } catch (error) {
      console.error('Error toggling service status:', error);
      throw error;
    }
  }

  @Put('services/:serviceIndex/toggle-platform-visibility')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Toggle whether service is visible on the Rose des Vins platform' })
  async toggleServicePlatformVisibility(
    @Param('serviceIndex') serviceIndex: string,
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;
      const index = parseInt(serviceIndex);

      if (isNaN(index) || index < 0) {
        throw new HttpException('Invalid service index', HttpStatus.BAD_REQUEST);
      }

      const result = await this.domainProfileService.toggleServicePlatformVisibility(userId, index);

      return {
        success: true,
        message: 'Service platform visibility updated successfully',
        data: result
      };
    } catch (error) {
      console.error('Error toggling service platform visibility:', error);
      throw error;
    }
  }

  @Put('services/:serviceId/booking-settings')
  @UseGuards(UserGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update service booking restrictions and availability settings' })
  @ApiBody({
    description: 'Service booking settings',
    schema: {
      type: 'object',
      properties: {
        bookingRestrictionActive: { 
          type: 'boolean',
          description: 'Enable or disable booking time restrictions'
        },
        bookingRestrictionTime: { 
          type: 'string',
          enum: ['24h', '48h'],
          description: 'Minimum advance booking time required'
        },
        multipleBookings: { 
          type: 'boolean',
          description: 'Allow multiple bookings in the same time slot'
        },
        bloqueCreneau: {
          type: 'boolean',
          description: 'When true, bookings block calendar slots and sync to external calendar'
        },
        hasCustomAvailability: { 
          type: 'boolean',
          description: 'Enable custom date-based availability for this service'
        },
        stripeEnabled: {
          type: 'boolean',
          description: 'Enable Stripe online payment for this service'
        },
        depositEnabled: {
          type: 'boolean',
          description: 'Require a deposit percentage instead of full online payment'
        },
        depositPercent: {
          type: 'number',
          minimum: 10,
          maximum: 100,
          description: 'Deposit percentage of total (10-100)'
        },
        dateAvailability: {
          type: 'array',
          description: 'Custom availability configuration for specific dates',
          items: {
            type: 'object',
            properties: {
              date: { type: 'string', format: 'date', description: 'Date in YYYY-MM-DD format' },
              enabled: { type: 'boolean', description: 'Whether service is available on this date' },
              morningEnabled: { type: 'boolean', description: 'Morning time slot availability' },
              morningFrom: { type: 'string', pattern: '^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$', description: 'Morning start time (HH:MM)' },
              morningTo: { type: 'string', pattern: '^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$', description: 'Morning end time (HH:MM)' },
              afternoonEnabled: { type: 'boolean', description: 'Afternoon time slot availability' },
              afternoonFrom: { type: 'string', pattern: '^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$', description: 'Afternoon start time (HH:MM)' },
              afternoonTo: { type: 'string', pattern: '^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$', description: 'Afternoon end time (HH:MM)' }
            },
            required: ['date', 'enabled']
          }
        }
      }
    }
  })
  async updateServiceBookingSettings(
    @Param('serviceId') serviceId: string,
    @Body() bookingSettings: {
      bookingRestrictionActive?: boolean;
      bookingRestrictionTime?: string;
      multipleBookings?: boolean;
      bloqueCreneau?: boolean;
      hasCustomAvailability?: boolean;
      stripeEnabled?: boolean;
      depositEnabled?: boolean;
      depositPercent?: number | null;
      dateAvailability?: Array<{
        date: string;
        enabled: boolean;
        morningEnabled?: boolean;
        morningFrom?: string;
        morningTo?: string;
        afternoonEnabled?: boolean;
        afternoonFrom?: string;
        afternoonTo?: string;
      }>;
    },
    @CurrentUser() user: any
  ): Promise<{
    success: boolean;
    message: string;
    data: any;
  }> {
    try {
      const userId = user.sub;

      // Validate booking restriction time if provided
      if (bookingSettings.bookingRestrictionTime && 
          !['last_minute', '1h', '2h', '4h', '24h', '48h', '72h', '7d', '10d'].includes(bookingSettings.bookingRestrictionTime)) {
        throw new HttpException(
          'Invalid booking restriction time. Must be one of: last_minute, 1h, 2h, 4h, 24h, 48h, 72h, 7d, 10d',
          HttpStatus.BAD_REQUEST
        );
      }

      if (bookingSettings.depositPercent !== undefined && bookingSettings.depositPercent !== null) {
        const pct = Number(bookingSettings.depositPercent);
        if (Number.isNaN(pct) || pct < 10 || pct > 100) {
          throw new HttpException(
            'depositPercent must be between 10 and 100',
            HttpStatus.BAD_REQUEST,
          );
        }
      }

      // Convert date strings to Date objects if dateAvailability is provided
      const processedBookingSettings: {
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
      } = {
        bookingRestrictionActive: bookingSettings.bookingRestrictionActive,
        bookingRestrictionTime: bookingSettings.bookingRestrictionTime,
        multipleBookings: bookingSettings.multipleBookings,
        ...(bookingSettings.bloqueCreneau !== undefined && { bloqueCreneau: bookingSettings.bloqueCreneau }),
        hasCustomAvailability: bookingSettings.hasCustomAvailability,
        ...(bookingSettings.stripeEnabled !== undefined && { stripeEnabled: bookingSettings.stripeEnabled }),
        ...(bookingSettings.depositEnabled !== undefined && { depositEnabled: bookingSettings.depositEnabled }),
        ...(bookingSettings.depositPercent !== undefined && { depositPercent: bookingSettings.depositPercent }),
        dateAvailability: bookingSettings.dateAvailability ? 
          bookingSettings.dateAvailability.map(dateConfig => ({
            date: new Date(dateConfig.date),
            enabled: dateConfig.enabled,
            morningEnabled: dateConfig.morningEnabled ?? false,
            morningFrom: dateConfig.morningFrom ?? '',
            morningTo: dateConfig.morningTo ?? '',
            afternoonEnabled: dateConfig.afternoonEnabled ?? false,
            afternoonFrom: dateConfig.afternoonFrom ?? '',
            afternoonTo: dateConfig.afternoonTo ?? ''
          })) : undefined
      };

      const result = await this.domainProfileService.updateServiceBookingSettings(
        userId, 
        serviceId, 
        processedBookingSettings
      );

      return {
        success: true,
        message: 'Service booking settings updated successfully',
        data: result
      };
    } catch (error) {
      console.error('Error updating service booking settings:', error);
      
      if (error.message?.includes('not found')) {
        throw new HttpException(
          'Service not found or access denied',
          HttpStatus.NOT_FOUND
        );
      }
      
      throw error;
    }
  }

  @Post('admin/migrate-stripe-enabled')
  @ApiOperation({ summary: 'Backfill stripeEnabled=false on all service sub-documents missing the field' })
  @ApiResponse({ status: 201, description: 'Returns matched and modified document counts' })
  async backfillStripeEnabled() {
    return this.domainProfileService.backfillStripeEnabled();
  }
}
