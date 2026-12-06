import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { User } from './user.schema';
import { ExperienceCategory } from './experience-category.schema';

@Schema()
export class Service {
  @Prop({ required: true, trim: true })
  name: string;

  @Prop({ required: true, trim: true })
  description: string;

  @Prop({ required: true, trim: true })
  numberOfPeople: string;

  @Prop({ required: true, min: 0 })
  pricePerPerson: number;

  /** Optional child rate; defaults to 0 (free / not charged separately). */
  @Prop({ default: 0, min: 0 })
  pricePerChild: number;

  /** When true, use priceTiers (exactly 2 bands) instead of flat pricePerPerson alone. */
  @Prop({ default: false })
  priceTiersEnabled: boolean;

  @Prop({
    type: [{
      upTo: { type: Number, required: true, min: 1 },
      pricePerPerson: { type: Number, required: true, min: 0 },
    }],
    default: [],
  })
  priceTiers: { upTo: number; pricePerPerson: number }[];

  @Prop({ required: true, min: 1 })
  timeOfServiceInMinutes: number;

  @Prop({ required: true, min: 0 })
  numberOfWinesTasted: number;

  @Prop({ type: [String], required: true })
  languagesOffered: string[];

  @Prop({ 
    type: Types.ObjectId, 
    ref: ExperienceCategory.name,
    required: false
  })
  category: Types.ObjectId;

  @Prop({ required: false, trim: true })
  serviceBannerUrl: string;

  @Prop({ default: true })
  isActive: boolean;

  @Prop({ default: true })
  visibleOnPlatform: boolean;

  @Prop({ default: true })
  stripeEnabled: boolean;

  @Prop({ default: false })
  depositEnabled: boolean;

  @Prop({ required: false, min: 10, max: 100 })
  depositPercent?: number;

  @Prop({ default: true })
  bookingRestrictionActive: boolean;

  @Prop({ 
    type: String,
    enum: ['last_minute', '1h', '2h', '4h', '24h', '48h', '72h', '7d', '10d'],
    default: 'last_minute'
  })
  bookingRestrictionTime: string;

  @Prop({ default: false })
  multipleBookings: boolean;

  /** When true (default), bookings for this service block calendar slots and sync externally. */
  @Prop({ default: true })
  bloqueCreneau: boolean;

  @Prop({ default: false })
  hasCustomAvailability: boolean;

  @Prop({
    type: [{
      date: { type: Date, required: true },
      enabled: { type: Boolean, default: false },
      morningEnabled: { type: Boolean, default: false },
      morningFrom: { type: String, default: '' },
      morningTo: { type: String, default: '' },
      afternoonEnabled: { type: Boolean, default: false },
      afternoonFrom: { type: String, default: '' },
      afternoonTo: { type: String, default: '' }
    }],
    default: []
  })
  dateAvailability: {
    date: Date;
    enabled: boolean;
    morningEnabled: boolean;
    morningFrom: string;
    morningTo: string;
    afternoonEnabled: boolean;
    afternoonFrom: string;
    afternoonTo: string;
  }[];
}

export const ServiceSchema = SchemaFactory.createForClass(Service);

@Schema({
  timestamps: true,
  collection: 'domain-profiles',
})
export class DomainProfile extends Document {
  @Prop({ 
    type: Types.ObjectId, 
    ref: User.name, 
    required: true,
    unique: true,
    index: true 
  })
  userId: Types.ObjectId;

  @Prop({
    type: String,
    unique: true,
    sparse: true,
    index: true,
  })
  slug?: string;

  @Prop({ required: true, trim: true })
  domainDescription: string;

  @Prop({ trim: true })
  domainProfilePictureUrl?: string;

  @Prop({ trim: true })
  domainLogoUrl?: string;

  @Prop({ 
    required: true, 
    trim: true,
    match: /^#([A-Fa-f0-9]{6}|[A-Fa-f0-9]{3})$/,
    default: '#3A7B59'
  })
  colorCode: string;

  @Prop({ type: [String], default: [] })
  cepages: string[];

  @Prop({ type: [String], default: [] })
  couleurs: string[];

  @Prop({ type: [String], default: [] })
  languages: string[];

  @Prop({ type: [String], default: [] })
  informationsPratiques: string[];

  @Prop({ type: [String], default: [] })
  classifications: string[];

  /** Day keys: Monday…Sunday → list of time range strings */
  @Prop({ type: Map, of: [String], default: {} })
  openingHours?: Map<string, string[]>;

  @Prop({ type: [ServiceSchema], default: [] })
  services: Service[];

  createdAt: Date;
  updatedAt: Date;
}

export const DomainProfileSchema = SchemaFactory.createForClass(DomainProfile);

// Indexes
DomainProfileSchema.index({ userId: 1 });
DomainProfileSchema.index({ 'services.isActive': 1 });
DomainProfileSchema.index({ 'services.visibleOnPlatform': 1 });
DomainProfileSchema.index({ createdAt: -1 });
