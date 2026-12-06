import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtModule } from '@nestjs/jwt';
import { UsersService } from './users.service';
import { UsersController } from './users.controller';
import { User, UserSchema } from '../schemas/user.schema';
import { Subscription, SubscriptionSchema } from '../schemas/subscriptions.schema';
import { NewsletterSubscription, NewsletterSubscriptionSchema } from '../schemas/newsletter-subscription.schema';
import { TrustedDevice, TrustedDeviceSchema } from '../schemas/trusted-device.schema';
import { LoginOtpChallenge, LoginOtpChallengeSchema } from '../schemas/login-otp-challenge.schema';
import { AdminGuard } from '../guards/admin.guard';
import { EmailModule } from '../email/email.module';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: User.name, schema: UserSchema },
      { name: Subscription.name, schema: SubscriptionSchema },
      { name: NewsletterSubscription.name, schema: NewsletterSubscriptionSchema },
      { name: TrustedDevice.name, schema: TrustedDeviceSchema },
      { name: LoginOtpChallenge.name, schema: LoginOtpChallengeSchema },
    ]),
    JwtModule.register({
      secret: process.env.JWT_SECRET || 'your-super-secret-jwt-key-change-in-production',
      signOptions: { expiresIn: '28d' },
    }),
    EmailModule,
  ],
  controllers: [UsersController],
  providers: [UsersService, AdminGuard],
  exports: [UsersService, AdminGuard],
})
export class UsersModule {}
