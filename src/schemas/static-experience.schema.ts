import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

@Schema({
  timestamps: true,
})
export class StaticExperience extends Document {
  @Prop({
    type: String,
    required: true,
    trim: true
  })
  name: string;

  @Prop({
    type: String,
    unique: true,
    sparse: true,
    index: true,
  })
  slug?: string;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  category: string | null;

  @Prop({
    type: Types.ObjectId,
    ref: 'ExperienceCategory',
    required: false,
    default: null
  })
  category_ref: Types.ObjectId | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  address: string | null;

  @Prop({
    type: String,
    required: false,
    default: null,
    index: true
  })
  city: string | null;

  @Prop({
    type: Number,
    required: false,
    default: null,
    index: true
  })
  latitude: number | null;

  @Prop({
    type: Number,
    required: false,
    default: null,
    index: true
  })
  longitude: number | null;

  @Prop({
    type: Number,
    required: false,
    default: null,
    min: 0,
    max: 5
  })
  rating: number | null;

  @Prop({
    type: Number,
    required: false,
    default: 0
  })
  reviews: number;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  website: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  phone: string | null;

  @Prop({
    type: Map,
    of: [String],
    required: false,
    default: null
  })
  opening_hours: Map<string, string[]> | null;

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

  @Prop({ type: [String], default: [] })
  paymentMethods: string[];

  @Prop({ type: Number, required: false, default: null })
  prixMini: number | null;

  @Prop({ type: Number, required: false, default: null })
  prixMaxi: number | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  main_image: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  image_1: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  image_2: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  about: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  domain_name: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  domain_description: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  domain_profile_pic_url: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  domain_logo_url: string | null;

  @Prop({
    type: String,
    required: false,
    default: null
  })
  url: string | null;

  // Mongoose timestamps (automatically added by { timestamps: true })
  createdAt?: Date;
  updatedAt?: Date;
}

export const StaticExperienceSchema = SchemaFactory.createForClass(StaticExperience);

// Create indexes for better query performance
StaticExperienceSchema.index({ city: 1, category: 1 });
StaticExperienceSchema.index({ latitude: 1, longitude: 1 });
StaticExperienceSchema.index({ rating: -1 });
StaticExperienceSchema.index({ name: 'text', category: 'text', city: 'text' });
