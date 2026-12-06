import { Injectable, NotFoundException, BadRequestException, UnauthorizedException, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Subscription, SubscriptionType } from '../schemas/subscriptions.schema';
import { User, UserRole, AccountStatus } from '../schemas/user.schema';
import { EmailService } from '../email/email.service';

export interface CreateOrUpdateSubscriptionServiceDto {
  userId: string;
  startDate: Date;
  endDate: Date;
  notes?: string;
  isActive?: boolean;
  subscriptionType?: SubscriptionType;
}

export interface GetAllSubscriptionsQueryDto {
  page?: number;
  limit?: number;
  status?: string;
  userId?: string;
  sortBy?: 'newest' | 'oldest' | 'expiring_soon' | 'expiring_late';
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(
    @InjectModel(Subscription.name) private subscriptionModel: Model<Subscription>,
    @InjectModel(User.name) private userModel: Model<User>,
    private readonly emailService: EmailService,
  ) {}

  // @Cron(CronExpression.EVERY_DAY_AT_9AM)
  // async checkExpiringSubscriptions(): Promise<void> {
  //   const now = new Date();
  //   const in7Days = new Date();
  //   in7Days.setDate(now.getDate() + 7);

  //   // Find active subscriptions expiring between today and 7 days from now (day-precise)
  //   const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  //   const endOf7thDay = new Date(in7Days.getFullYear(), in7Days.getMonth(), in7Days.getDate(), 23, 59, 59, 999);

  //   const expiringSubscriptions = await this.subscriptionModel
  //     .find({
  //       isActive: true,
  //       endDate: { $gte: startOfToday, $lte: endOf7thDay },
  //     })
  //     .populate('userId', 'firstName lastName email domainName')
  //     .exec();

  //   this.logger.log(`Found ${expiringSubscriptions.length} subscription(s) expiring within 7 days`);

  //   for (const sub of expiringSubscriptions) {
  //     const user = sub.userId as any;
  //     if (!user) continue;
  //     try {
  //       await this.emailService.sendSubscriptionExpiryWarning({
  //         userFullName: `${user.firstName} ${user.lastName}`,
  //         userEmail: user.email,
  //         domainName: user.domainName,
  //         expiryDate: sub.endDate,
  //       });
  //     } catch (err) {
  //       this.logger.error(`Failed to send expiry warning for user ${user.email}:`, err.message);
  //     }
  //   }
  // }

  async createOrUpdateSubscription(adminId: string, subscriptionDto: CreateOrUpdateSubscriptionServiceDto): Promise<{
    subscription: Subscription;
    isNew: boolean;
  }> {
    // Convert userId to ObjectId
    const userObjectId = new Types.ObjectId(subscriptionDto.userId);
    
    const user = await this.userModel.findOne({
      _id: userObjectId,
      role: UserRole.USER,
      accountStatus: { $in: [AccountStatus.APPROVED, AccountStatus.ACTIVE] }
    });

    if (!user) {
      throw new NotFoundException('User not found or not eligible for subscription');
    }

    // Validate dates
    if (new Date(subscriptionDto.endDate) <= new Date(subscriptionDto.startDate)) {
      throw new BadRequestException('End date must be after start date');
    }

    // Check if user already has a subscription
    const existingSubscription = await this.subscriptionModel.findOne({
      userId: userObjectId
    });

    if (existingSubscription) {
      // Update existing subscription
      const updateData: any = {
        startDate: subscriptionDto.startDate,
        endDate: subscriptionDto.endDate,
        notes: subscriptionDto.notes,
        adminId: adminId,
      };

      if (subscriptionDto.subscriptionType !== undefined) {
        updateData.subscriptionType = subscriptionDto.subscriptionType;
      }

      // Handle isActive field - use provided value or keep existing, but default to true if deactivating
      if (subscriptionDto.isActive !== undefined) {
        updateData.isActive = subscriptionDto.isActive;
        // If deactivating, clear cancellation fields; if activating, also clear them
        updateData.cancelledById = null;
        updateData.cancelledAt = null;
      }

      const updatedSubscription = await this.subscriptionModel.findByIdAndUpdate(
        existingSubscription._id,
        updateData,
        { new: true }
      ).populate('userId', 'firstName lastName email domainName')
       .populate('adminId', 'firstName lastName email')
       .exec();

      if (!updatedSubscription) {
        throw new NotFoundException('Failed to update subscription');
      }

      return {
        subscription: updatedSubscription,
        isNew: false
      };
    } else {
      // Create new subscription
      const newSubscription = new this.subscriptionModel({
        userId: userObjectId,
        adminId: adminId,
        startDate: subscriptionDto.startDate,
        endDate: subscriptionDto.endDate,
        notes: subscriptionDto.notes,
        isActive: subscriptionDto.isActive !== undefined ? subscriptionDto.isActive : true,
        subscriptionType: subscriptionDto.subscriptionType ?? SubscriptionType.OUTIL,
      });

      const savedSubscription = await newSubscription.save();
      
      const populatedSubscription = await this.subscriptionModel
        .findById(savedSubscription._id)
        .populate('userId', 'firstName lastName email domainName')
        .populate('adminId', 'firstName lastName email')
        .exec();

      if (!populatedSubscription) {
        throw new NotFoundException('Failed to retrieve created subscription');
      }

      return {
        subscription: populatedSubscription,
        isNew: true
      };
    }
  }

  async getAllSubscriptions(queryDto: GetAllSubscriptionsQueryDto): Promise<{
    subscriptions: Subscription[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const { page = 1, limit = 10, status, userId, sortBy, dateFrom, dateTo, search } = queryDto;
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (status) {
      if (status === 'active') {
        filter.isActive = true;
      } else if (status === 'inactive') {
        filter.isActive = false;
      }
    }
    if (userId) filter.userId = new Types.ObjectId(userId);

    // Search filter — match against populated user fields using a pipeline (handled via $lookup)
    // We store the search term and apply post-populate filtering below
    const searchTerm = search?.trim().toLowerCase() || '';

    // Date range filter on startDate
    if (dateFrom || dateTo) {
      filter.startDate = {};
      if (dateFrom) filter.startDate.$gte = new Date(dateFrom);
      if (dateTo) {
        const toDate = new Date(dateTo);
        toDate.setHours(23, 59, 59, 999);
        filter.startDate.$lte = toDate;
      }
    }

    let sortOption: any = { createdAt: -1 }; // default: newest first
    if (sortBy === 'oldest')        sortOption = { startDate: 1 };
    else if (sortBy === 'newest')   sortOption = { startDate: -1 };
    else if (sortBy === 'expiring_soon') sortOption = { endDate: 1 };
    else if (sortBy === 'expiring_late') sortOption = { endDate: -1 };

    let subscriptions: Subscription[];
    let total: number;

    if (searchTerm) {
      // Fetch all matching (no pagination) then filter by search, then paginate in memory
      const allSubs = await this.subscriptionModel
        .find(filter)
        .populate('userId', 'firstName lastName email domainName phoneNumber')
        .populate('adminId', 'firstName lastName email')
        .populate('cancelledById', 'firstName lastName email')
        .sort(sortOption)
        .exec();

      const filtered = allSubs.filter(sub => {
        const u = sub.userId as any;
        if (!u) return false;
        return (
          u.firstName?.toLowerCase().includes(searchTerm) ||
          u.lastName?.toLowerCase().includes(searchTerm) ||
          u.email?.toLowerCase().includes(searchTerm) ||
          u.domainName?.toLowerCase().includes(searchTerm)
        );
      });

      total = filtered.length;
      subscriptions = filtered.slice(skip, skip + limit);
    } else {
      [subscriptions, total] = await Promise.all([
        this.subscriptionModel
          .find(filter)
          .populate('userId', 'firstName lastName email domainName phoneNumber')
          .populate('adminId', 'firstName lastName email')
          .populate('cancelledById', 'firstName lastName email')
          .sort(sortOption)
          .skip(skip)
          .limit(limit)
          .exec(),
        this.subscriptionModel.countDocuments(filter)
      ]);
    }

    console.log(`Found ${total} total subscriptions with filter:`, filter);

    // Debug: Let's also check total counts
    const totalActive = await this.subscriptionModel.countDocuments({ isActive: true });
    const totalInactive = await this.subscriptionModel.countDocuments({ isActive: false });
    console.log(`Database stats: Total active: ${totalActive}, Total inactive: ${totalInactive}`);

    return {
      subscriptions,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }
}
