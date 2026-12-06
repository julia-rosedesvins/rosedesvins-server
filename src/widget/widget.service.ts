import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Subscription, SubscriptionType } from '../schemas/subscriptions.schema';
import { DomainProfile } from '../schemas/domain-profile.schema';
import { Availability } from '../schemas/availability.schema';
import { PaymentMethods } from '../schemas/payment-methods.schema';
import { WidgetDataQueryDto } from '../validators/widget.validators';
import { NotificationPreferences } from 'src/schemas/notification-preferences.schema';

@Injectable()
export class WidgetService {
  constructor(
    @InjectModel(Subscription.name) private subscriptionModel: Model<Subscription>,
    @InjectModel(DomainProfile.name) private domainProfileModel: Model<DomainProfile>,
    @InjectModel(Availability.name) private availabilityModel: Model<Availability>,
    @InjectModel(PaymentMethods.name) private paymentMethodsModel: Model<PaymentMethods>,
    @InjectModel(NotificationPreferences.name) private notificationPreferencesModel: Model<NotificationPreferences>,
  ) { }

  async getWidgetData(query: WidgetDataQueryDto) {
    const { userId, serviceId } = query;

    // Convert string IDs to ObjectIds
    const userObjectId = new Types.ObjectId(userId);
    const serviceObjectId = new Types.ObjectId(serviceId);

    // 1. Check if user subscription is active (only blocked if manually set to inactive)
    const subscription = await this.subscriptionModel
      .findOne({
        userId: userObjectId,
        isActive: true,
      })
      .exec();

    if (!subscription) {
      throw new BadRequestException('User subscription is not active');
    }

    if (subscription.subscriptionType === SubscriptionType.PLATEFORME) {
      throw new BadRequestException(
        'Widget embed is not available for Plateforme subscriptions',
      );
    }

    // 2. Get domain profile with the specific service
    const domainProfile = await this.domainProfileModel
      .findOne({
        userId: userObjectId,
        'services._id': serviceObjectId
      })
      .exec();

    if (!domainProfile) {
      throw new NotFoundException('Domain profile or service not found');
    }

    // Find the specific service within the domain profile
    const service = domainProfile.services.find(
      (s: any) => s._id.toString() === serviceId
    );

    if (!service) {
      throw new NotFoundException('Service not found');
    }

    // 3. Get availability data (optional)
    const availability = await this.availabilityModel
      .findOne({ userId: userObjectId })
      .exec();

    // 4. Get payment methods (optional)
    const paymentMethods = await this.paymentMethodsModel
      .findOne({ userId: userId })
      .exec();

    // 5. Get notification preferences (optional)
    const notificationPreferences = await this.notificationPreferencesModel
      .findOne({ userId: userId })
      .exec();

    // Return the combined data
    return {
      subscription: {
        id: subscription._id,
        startDate: subscription.startDate,
        endDate: subscription.endDate,
        isActive: subscription.isActive,
        subscriptionType: subscription.subscriptionType ?? SubscriptionType.OUTIL,
      },
      domainProfile: {
        domainDescription: domainProfile.domainDescription,
        // domainProfilePictureUrl: domainProfile.domainProfilePictureUrl,
        domainProfilePictureUrl: service.serviceBannerUrl || domainProfile.domainProfilePictureUrl,
        domainLogoUrl: domainProfile.domainLogoUrl,
        colorCode: domainProfile.colorCode,
      },
      service: {
        id: (service as any)._id,
        name: service.name,
        description: service.description,
        numberOfPeople: service.numberOfPeople,
        pricePerPerson: service.pricePerPerson,
        pricePerChild: (service as any).pricePerChild ?? 0,
        priceTiersEnabled: (service as any).priceTiersEnabled === true,
        priceTiers: Array.isArray((service as any).priceTiers) ? (service as any).priceTiers : [],
        timeOfServiceInMinutes: service.timeOfServiceInMinutes,
        numberOfWinesTasted: service.numberOfWinesTasted,
        languagesOffered: (service.languagesOffered || []).filter((l: string) => l && l.trim().toLowerCase() !== 'autre'),
        isActive: service.isActive,
        depositEnabled: (service as any).depositEnabled === true,
        depositPercent: (service as any).depositPercent ?? null,
      },
      availability: availability ? {
        weeklyAvailability: availability.weeklyAvailability,
        publicHolidays: [], // Public holidays feature disabled — re-enable by replacing [] with availability.publicHolidays
        specialDateOverrides: service.dateAvailability && service.hasCustomAvailability ? service.dateAvailability : [],
        timezone: availability.timezone,
        defaultSlotDuration: availability.defaultSlotDuration,
        bufferTime: availability.bufferTime,
        bookingRestrictionTime: service.bookingRestrictionTime ?? 'last_minute',
        multipleBookingsSameSlot: service.multipleBookings,
        isActive: availability.isActive
      } : {
        weeklyAvailability: null,
        publicHolidays: [],
        specialDateOverrides: [],
        timezone: 'Europe/Paris',
        defaultSlotDuration: 30,
        bufferTime: 0,
        bookingRestrictionTime: null,
        multipleBookingsSameSlot: false,
        isActive: false,
      },
      paymentMethods: {
        methods: paymentMethods ? paymentMethods.methods : [],
        cancellationPolicy: paymentMethods?.cancellationPolicy ?? null,
        stripeConnect: (paymentMethods?.stripeConnect && service.stripeEnabled !== false) ? {
          stripeAccountId: paymentMethods.stripeConnect.stripeAccountId,
          chargesEnabled: paymentMethods.stripeConnect.chargesEnabled,
        } : null,
      },
      notificationPreferences: notificationPreferences ? {
        // bookingAdvanceLimit: notificationPreferences.bookingAdvanceLimit,
        bookingAdvanceLimit: service.bookingRestrictionTime ?? 'last_minute',
      } : {
        bookingAdvanceLimit: '1_hour',
      }
    };
  }
}
