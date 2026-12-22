import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { CommonModule } from './common/common.module';
import { CustomConfigModule } from './config/config.module';
import { UsersModule } from './users/users.module';
import { EmailModule } from './email/email.module';
import { SmsModule } from './sms/sms.module';
import { ContactDetailsModule } from './contact-details/contact-details.module';
import { SubscriptionModule } from './subscription/subscription.module';
import { DomainProfileModule } from './domain-profile/domain-profile.module';
import { ConnectorModule } from './connector/connector.module';
import { AvailabilityModule } from './availability/availability.module';
import { NotificationPreferencesModule } from './notification-preferences/notification-preferences.module';
import { PaymentMethodsModule } from './payment-methods/payment-methods.module';
import { WidgetModule } from './widget/widget.module';
import { UserBookingsModule } from './user-bookings/user-bookings.module';
import { EventsModule } from './events/events.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ScheduleModule } from '@nestjs/schedule';
import { DashboardAnalyticsModule } from './dashboard-analytics/dashboard-analytics.module';
import { SupportContactModule } from './support-contact/support-contact.module';
import { WebModule } from './web/web.module';
import { RegionsModule } from './regions/regions.module';
import { StaticExperiencesModule } from './static-experiences/static-experiences.module';
import { ExperienceCategoriesModule } from './experience-categories/experience-categories.module';
import { VigneronDuMoisModule } from './vigneron-du-mois/vigneron-du-mois.module';
import { NewsletterModule } from './newsletter/newsletter.module';
import { MediaSyncModule } from './media-sync/media-sync.module';
import { CitiesModule } from './cities/cities.module';
import { StripeCheckoutModule } from './stripe-checkout/stripe-checkout.module';
import { OutilModule } from './outil/outil.module';
import { EmailTestModule } from './email-test/email-test.module';

@Module({
  imports: [CustomConfigModule, CommonModule, UsersModule, EmailModule, SmsModule, EmailTestModule, ContactDetailsModule, SubscriptionModule, DomainProfileModule, ConnectorModule, AvailabilityModule, NotificationPreferencesModule, PaymentMethodsModule, WidgetModule, UserBookingsModule, EventsModule, NotificationsModule, ScheduleModule.forRoot(), DashboardAnalyticsModule, SupportContactModule, WebModule, RegionsModule, StaticExperiencesModule, ExperienceCategoriesModule, VigneronDuMoisModule, NewsletterModule, MediaSyncModule, CitiesModule, StripeCheckoutModule, OutilModule],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
