import { Injectable, Logger, BadRequestException, ConflictException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Event } from '../schemas/events.schema';
import { Connector } from '../schemas/connector.schema';
import { DomainProfile } from '../schemas/domain-profile.schema';
import { User } from '../schemas/user.schema';
import { EncryptionService } from '../common/encryption.service';
import { Buffer } from 'buffer';
import { Cron, CronExpression } from '@nestjs/schedule';
import axios from 'axios';
import { createDAVClient } from 'tsdav';
const dav = require('dav');

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);
  private calendarCache = new Map<string, { calendar: any; timestamp: number }>();
  private readonly CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache TTL

  constructor(
    @InjectModel(Event.name) private eventModel: Model<Event>,
    @InjectModel(Connector.name) private connectorModel: Model<Connector>,
    @InjectModel(DomainProfile.name) private domainProfileModel: Model<DomainProfile>,
    @InjectModel(User.name) private userModel: Model<User>,
  ) { }

  /**
   * Get all events for a specific user
   * @param userId - User ID to get events for
   * @returns Promise with user's events
   */
  async getUserEvents(userId: string): Promise<Event[]> {
    try {
      const userObjectId = new Types.ObjectId(userId);

      // Load non-deleted events + soft-deleted booking events (so a restored booking can reappear)
      const events = await this.eventModel
        .find({
          userId: userObjectId,
          $or: [
            { isDeleted: { $ne: true } },
            { eventType: 'booking' },
          ],
        })
        .populate('bookingId')
        .sort({ eventDate: 1, eventTime: 1 })
        .lean()
        .exec();

      // Booking events: visibility is driven by booking.isDeleted (not event.isDeleted alone).
      // If the booking was restored but the event flags were not, heal the event.
      const visibleEvents: any[] = [];
      for (const event of events) {
        if (event.eventType === 'booking') {
          const booking = event.bookingId as any;
          if (!booking || booking.isDeleted === true) {
            continue;
          }

          if (event.isDeleted === true || event.eventStatus === 'cancelled') {
            await this.eventModel.updateOne(
              { _id: event._id },
              {
                $set: { isDeleted: false, eventStatus: 'active' },
                $unset: { deletedAt: 1 },
              },
            );
            event.isDeleted = false;
            event.eventStatus = 'active';
            delete (event as any).deletedAt;
          }

          visibleEvents.push(event);
          continue;
        }

        if (event.isDeleted === true) {
          continue;
        }
        visibleEvents.push(event);
      }

      // Get domain profile to access services information
      const domainProfile = await this.domainProfileModel
        .findOne({ userId: userObjectId })
        .lean()
        .exec();

      // Enhance events with service information
      const eventsWithServices = visibleEvents.map(event => {
        if (event.bookingId && (event.bookingId as any).serviceId && domainProfile) {
          const serviceId = (event.bookingId as any).serviceId.toString();
          const service = domainProfile.services.find(s => (s as any)._id?.toString() === serviceId);

          if (service) {
            return {
              ...event,
              serviceInfo: {
                name: service.name,
                description: service.description,
                pricePerPerson: service.pricePerPerson,
                timeOfServiceInMinutes: service.timeOfServiceInMinutes
              }
            };
          }
        }
        return event;
      });

      return eventsWithServices;
    } catch (error) {
      throw error;
    }
  }

  /**
   * Get public schedule for a specific user - only date and time information
   * @param userId - User ID to get schedule for
   * @returns Promise with user's event dates and times only
   */
  async getPublicUserSchedule(userId: string): Promise<{ eventDate: Date; eventTime: string; eventEndTime?: string; eventType?: string; isAllDay?: boolean; totalParticipants?: number; serviceId?: string; selectedLanguage?: string; blocksSlot?: boolean }[]> {
    try {
      const userObjectId = new Types.ObjectId(userId);

      const schedule = await this.eventModel
        .find({
          userId: userObjectId,
          $or: [
            { eventStatus: 'active', isDeleted: { $ne: true } },
            { eventType: 'booking' },
          ],
        })
        .select('eventDate eventTime eventEndTime eventType bookingId isAllDay eventStatus isDeleted blocksSlot')
        .populate({
          path: 'bookingId',
          select: 'participantsAdults participantsEnfants serviceId selectedLanguage isDeleted',
        })
        .sort({ eventDate: 1, eventTime: 1 })
        .lean()
        .exec();

      const visibleSchedule: typeof schedule = [];
      for (const event of schedule) {
        if (event.eventType === 'booking') {
          const booking = event.bookingId as any;
          if (!booking || booking.isDeleted === true) {
            continue;
          }
          if (event.isDeleted === true || event.eventStatus === 'cancelled') {
            await this.eventModel.updateOne(
              { _id: (event as any)._id },
              {
                $set: { isDeleted: false, eventStatus: 'active' },
                $unset: { deletedAt: 1 },
              },
            );
            event.isDeleted = false;
            event.eventStatus = 'active';
          }
          visibleSchedule.push(event);
          continue;
        }

        if (event.isDeleted === true || event.eventStatus !== 'active') {
          continue;
        }
        visibleSchedule.push(event);
      }

      // Transform the data to include total participants, event type, serviceId and selectedLanguage
      return visibleSchedule
        .filter((event) => {
          if (event.eventType === 'booking') {
            const booking = event.bookingId as any;
            if (!booking || booking.isDeleted === true) return false;
          }
          return true;
        })
        .map(event => {
        let totalParticipants: number | undefined = undefined;
        let serviceId: string | undefined = undefined;
        let selectedLanguage: string | undefined = undefined;

        // If this event has a booking, calculate total participants and extract serviceId + language
        if (event.bookingId && typeof event.bookingId === 'object') {
          const booking = event.bookingId as any;
          const adults = booking.participantsAdults || 0;
          const children = booking.participantsEnfants || 0;
          totalParticipants = adults + children;
          serviceId = booking.serviceId?.toString(); // Extract serviceId from booking
          selectedLanguage = booking.selectedLanguage; // Extract language from booking
        }

        return {
          eventDate: event.eventDate,
          eventTime: event.eventTime,
          eventEndTime: event.eventEndTime,
          eventType: event.eventType, // Include eventType to differentiate external events
          isAllDay: event.isAllDay || false,
          totalParticipants,
          serviceId, // Include serviceId to check if bookings are for the same service
          selectedLanguage, // Include language to enforce same-language constraint for multi-bookings
          blocksSlot: (event as any).blocksSlot !== false,
        };
      });
    } catch (error) {
      throw error;
    }
  }

  /**
   * Reject a new booking when it overlaps a busy slot.
   * External / personal / blocked events always block (even with multi-slot).
   * Multi-slot applies only to internal bookings of the same service AND the same start time.
   * Overlapping starts (e.g. 15:30 vs 16:00) are always blocked.
   * Bookings mirrored to Google stay eventType 'booking' and are not treated as external.
   */
  async assertSlotAvailable(params: {
    userId: Types.ObjectId;
    serviceId: string;
    bookingDate: Date;
    bookingTime: string;
    durationMinutes: number;
    participants: number;
    selectedLanguage?: string;
    multipleBookings: boolean;
    maxParticipants: number;
    excludeBookingId?: Types.ObjectId | string;
  }): Promise<void> {
    const dateKey = new Date(params.bookingDate).toISOString().slice(0, 10);
    const dayStart = new Date(`${dateKey}T00:00:00.000Z`);
    const dayEnd = new Date(`${dateKey}T23:59:59.999Z`);

    const slotStart = this.parseTimeToMinutes(params.bookingTime);
    const slotEnd = slotStart + params.durationMinutes;

    const events = await this.eventModel
      .find({
        userId: params.userId,
        eventDate: { $gte: dayStart, $lte: dayEnd },
        $or: [
          { eventStatus: 'active', isDeleted: { $ne: true } },
          { eventType: 'booking' },
        ],
      })
      .select('eventDate eventTime eventEndTime eventType bookingId isAllDay eventStatus isDeleted blocksSlot')
      .populate({
        path: 'bookingId',
        select: 'participantsAdults participantsEnfants serviceId selectedLanguage isDeleted',
      })
      .lean()
      .exec();

    const sameServiceBookings: Array<{
      participants: number;
      language?: string;
    }> = [];

    const excludeId = params.excludeBookingId?.toString();

    for (const event of events) {
      if (event.eventType === 'booking') {
        const booking = event.bookingId as any;
        if (!booking || booking.isDeleted === true) continue;
        if (event.isDeleted === true || event.eventStatus === 'cancelled') continue;
        const existingBookingId = (booking._id || event.bookingId)?.toString();
        if (excludeId && existingBookingId === excludeId) continue;
        // Non-blocking bookings (bloque créneau off) do not occupy slots
        if ((event as any).blocksSlot === false) continue;
      } else if (event.isDeleted === true || event.eventStatus !== 'active') {
        continue;
      }

      const eventDateKey = new Date(event.eventDate).toISOString().slice(0, 10);
      if (eventDateKey !== dateKey) continue;

      const isHardBlockType =
        event.eventType === 'external' ||
        event.eventType === 'personal' ||
        event.eventType === 'blocked';

      const allDay =
        event.isAllDay === true ||
        (event.eventTime === '00:00' &&
          (event.eventEndTime === '23:59' || event.eventEndTime === '23:59:59'));

      if (isHardBlockType && allDay) {
        throw new ConflictException(
          'This time slot is unavailable due to an external calendar event',
        );
      }

      const eventStart = this.parseTimeToMinutes(event.eventTime);
      let eventEnd = eventStart + params.durationMinutes;
      if (event.eventEndTime) {
        eventEnd = this.parseTimeToMinutes(event.eventEndTime);
        if (eventEnd < eventStart) eventEnd += 24 * 60;
      }

      if (!(slotStart < eventEnd && slotEnd > eventStart)) continue;

      if (isHardBlockType) {
        throw new ConflictException(
          'This time slot is unavailable due to an external calendar event',
        );
      }

      const booking = event.bookingId as any;
      const existingServiceId = booking?.serviceId?.toString();
      if (!existingServiceId || existingServiceId !== params.serviceId) {
        throw new ConflictException(
          'This time slot is unavailable because another experience is already booked',
        );
      }

      const sameStart = this.parseTimeToMinutes(event.eventTime) === slotStart;
      if (!sameStart) {
        throw new ConflictException(
          'This time slot overlaps another booking for the same experience',
        );
      }

      if (!params.multipleBookings) {
        throw new ConflictException('A booking already exists for this time slot');
      }

      sameServiceBookings.push({
        participants: (booking.participantsAdults || 0) + (booking.participantsEnfants || 0),
        language: booking.selectedLanguage,
      });
    }

    if (!sameServiceBookings.length) return;

    const existingParticipants = sameServiceBookings.reduce(
      (sum, b) => sum + b.participants,
      0,
    );
    if (existingParticipants + params.participants > params.maxParticipants) {
      throw new ConflictException(
        'This time slot does not have enough remaining capacity',
      );
    }

    const requiredLanguage = sameServiceBookings.find(
      (b) => b.language && String(b.language).trim() !== '',
    )?.language;
    if (
      requiredLanguage &&
      params.selectedLanguage &&
      params.selectedLanguage !== requiredLanguage
    ) {
      throw new ConflictException(
        'This time slot is already booked in a different language',
      );
    }
  }

  private parseTimeToMinutes(time: string): number {
    const [hours, minutes] = String(time || '00:00').split(':').map(Number);
    return (hours || 0) * 60 + (minutes || 0);
  }

  /**
   * Extract .ics file URLs from PROPFIND response
   */
  private extractIcsFilesFromResponse(responseText: string, baseCalendarUrl: string): string[] {
    const icsFiles: string[] = [];

    try {
      // Look for href elements containing .ics files
      const hrefMatches = responseText.match(/<d:href>([^<]*\.ics[^<]*)<\/d:href>/gi);

      if (hrefMatches) {
        for (const match of hrefMatches) {
          const href = match.replace(/<\/?d:href>/gi, '').trim();

          // Convert relative URLs to absolute URLs
          let fullUrl = href;
          if (href.startsWith('/')) {
            // Relative URL - construct full URL
            const baseUrl = new URL(baseCalendarUrl);
            fullUrl = `${baseUrl.protocol}//${baseUrl.host}${href}`;
          } else if (!href.startsWith('http')) {
            // Relative path within calendar
            fullUrl = baseCalendarUrl + (baseCalendarUrl.endsWith('/') ? '' : '/') + href;
          }

          icsFiles.push(fullUrl);
        }
      }
    } catch (error) {
      this.logger.warn('Error extracting .ics files:', error);
    }

    return icsFiles;
  }

  /**
   * Extract basic event information from .ics content
   */
  private extractBasicEventInfo(icsContent: string): any {
    try {
      const eventInfo: any = {};

      // Extract SUMMARY (event title)
      const summaryMatch = icsContent.match(/SUMMARY:(.*?)(?:\r?\n)/);
      if (summaryMatch) {
        eventInfo.title = summaryMatch[1].trim();
      }

      // Extract DTSTART (start date/time) with timezone information
      const dtstartMatch = icsContent.match(/DTSTART[^:]*:(.*?)(?:\r?\n)/);
      if (dtstartMatch) {
        const fullDtstart = dtstartMatch[0]; // Full DTSTART line including parameters
        eventInfo.startTime = dtstartMatch[1].trim();

        // Check if timezone is specified in DTSTART parameters
        const tzidMatch = fullDtstart.match(/TZID=([^:;]+)/);
        const isUtc = dtstartMatch[1].trim().endsWith('Z') || fullDtstart.includes('TZID=UTC');

        // Debug logging for timezone detection
        this.logger.log(`🔍 Timezone detection for event:`);
        this.logger.log(`   📄 Full DTSTART: ${fullDtstart}`);
        // this.logger.log(`   📅 Date value: ${dateStr}`);
        this.logger.log(`   🌍 TZID match: ${tzidMatch ? tzidMatch[1] : 'none'}`);
        this.logger.log(`   🕰️  Is UTC: ${isUtc}`);

        // Try to parse the date
        try {
          const dateStr = dtstartMatch[1].trim();
          if (dateStr.length === 8) {
            // YYYYMMDD format (all day event)
            const year = dateStr.substring(0, 4);
            const month = dateStr.substring(4, 6);
            const day = dateStr.substring(6, 8);
            eventInfo.startDate = `${year}-${month}-${day}`;
            eventInfo.isAllDay = true;
          } else if (dateStr.includes('T')) {
            // YYYYMMDDTHHMMSS format or YYYYMMDDTHHMMSSZ
            const datePart = dateStr.split('T')[0];
            const timePart = dateStr.split('T')[1].replace(/[Z]/g, '');

            const year = datePart.substring(0, 4);
            const month = datePart.substring(4, 6);
            const day = datePart.substring(6, 8);

            const hour = timePart.substring(0, 2);
            const minute = timePart.substring(2, 4);

            eventInfo.startDate = `${year}-${month}-${day}`;
            eventInfo.startTimeFormatted = `${hour}:${minute}`;
            eventInfo.isAllDay = false;

            // Handle timezone conversion for Orange calendar events
            // Orange (French telecom) typically stores events in Europe/Paris timezone
            if (isUtc) {
              // Only convert if explicitly marked as UTC (has 'Z' suffix or TZID=UTC)
              const convertedTime = this.convertUtcToParisTime(year, month, day, hour, minute);

              eventInfo.startDateLocal = convertedTime.date;
              eventInfo.startTimeLocal = convertedTime.time;
              eventInfo.timezone = 'UTC_converted_to_Europe/Paris';

              // Override the formatted time to use converted time
              eventInfo.startTimeFormatted = eventInfo.startTimeLocal;
              eventInfo.startDate = eventInfo.startDateLocal;

              this.logger.log(`🕐 Converted UTC time ${hour}:${minute} to Paris time ${convertedTime.time} (Date: ${convertedTime.date})`);
            } else if (tzidMatch) {
              // Handle explicit timezone (e.g., Europe/Paris)
              eventInfo.timezone = tzidMatch[1];
              this.logger.log(`🌍 Event timezone detected: ${tzidMatch[1]}`);
              // If already in Paris timezone or local, use as-is
              eventInfo.startTimeLocal = eventInfo.startTimeFormatted;
              eventInfo.startDateLocal = eventInfo.startDate;
            } else {
              // No timezone specified - Orange calendar quirk needs +5 hour adjustment
              // Based on user feedback: 13:00 from Orange should display as 18:00
              this.logger.log(`🍊 Orange event without explicit timezone, applying +5h adjustment`);

              const hourNum = parseInt(hour);
              const minuteNum = parseInt(minute);

              // Add 5 hours to match expected behavior (13:00 → 18:00)
              let adjustedHour = hourNum + 5;
              let adjustedDate = eventInfo.startDate;

              // Handle day overflow
              if (adjustedHour >= 24) {
                adjustedHour = adjustedHour - 24;
                // Add one day to the date
                const currentDate = new Date(eventInfo.startDate);
                currentDate.setDate(currentDate.getDate() + 1);
                adjustedDate = currentDate.toISOString().split('T')[0];
              }

              const adjustedTime = `${adjustedHour.toString().padStart(2, '0')}:${minute}`;

              eventInfo.startTimeFormatted = adjustedTime;
              eventInfo.startTimeLocal = adjustedTime;
              eventInfo.startDateLocal = adjustedDate;
              eventInfo.timezone = 'Orange_calendar_adjusted_+5h';

              this.logger.log(`🕐 Orange calendar time adjustment: ${hour}:${minute} → ${adjustedTime} (+5 hours)`);
            }
          }
        } catch (parseError) {
          this.logger.warn('Error parsing date:', parseError);
        }
      }

      // Extract DTEND (end date/time)
      const dtendMatch = icsContent.match(/DTEND[^:]*:(.*?)(?:\r?\n)/);
      if (dtendMatch) {
        eventInfo.endTime = dtendMatch[1].trim();

        // Parse end time similar to start time
        try {
          const endDateStr = dtendMatch[1].trim();
          if (endDateStr.includes('T') && !eventInfo.isAllDay) {
            const endTimePart = endDateStr.split('T')[1].replace(/[Z]/g, '');
            const endHour = endTimePart.substring(0, 2);
            const endMinute = endTimePart.substring(2, 4);

            eventInfo.endTimeFormatted = `${endHour}:${endMinute}`;

            // Apply same timezone adjustments as start time
            if (eventInfo.timezone === 'Orange_calendar_adjusted_+5h') {
              const endHourNum = parseInt(endHour);
              let adjustedEndHour = endHourNum + 5;

              // Handle day overflow
              if (adjustedEndHour >= 24) {
                adjustedEndHour = adjustedEndHour - 24;
              }

              eventInfo.endTimeFormatted = `${adjustedEndHour.toString().padStart(2, '0')}:${endMinute}`;
              this.logger.log(`🕐 Orange calendar end time adjustment: ${endHour}:${endMinute} → ${eventInfo.endTimeFormatted} (+5 hours)`);
            }
          } else if (eventInfo.isAllDay) {
            eventInfo.endTimeFormatted = '23:59'; // All-day events end at end of day
          }
        } catch (parseError) {
          this.logger.warn('Error parsing end time:', parseError);
        }
      }

      // Extract DESCRIPTION
      const descMatch = icsContent.match(/DESCRIPTION:(.*?)(?:\r?\n)/);
      if (descMatch) {
        eventInfo.description = descMatch[1].trim();
      }

      // Extract UID
      const uidMatch = icsContent.match(/UID:(.*?)(?:\r?\n)/);
      if (uidMatch) {
        eventInfo.uid = uidMatch[1].trim();
      }

      return eventInfo;

    } catch (error) {
      this.logger.warn('Error parsing event info:', error);
      return null;
    }
  }

  /**
   * Sync events from all calendar connectors to the events table
   * @returns Promise with sync results
   */
  async syncEventsFromConnectors(): Promise<{
    success: boolean;
    message: string;
    data: {
      totalProcessed: number;
      syncResults: any[];
    };
  }> {
    try {
      this.logger.log('🔄 Starting calendar sync process...');

      const connectors = await this.connectorModel.find().exec();

      if (!connectors || connectors.length === 0) {
        return {
          success: true,
          message: 'No calendar connectors found to sync',
          data: {
            totalProcessed: 0,
            syncResults: []
          }
        };
      }

      this.logger.log(`📊 Found ${connectors.length} connector(s) to process`);

      const { totalProcessed, syncResults } = await this.runConnectorSync(connectors);

      this.logger.log(`✅ Sync process completed. Processed ${totalProcessed} active connectors`);

      return {
        success: true,
        message: `Calendar sync completed. Processed ${totalProcessed} active connectors.`,
        data: {
          totalProcessed,
          syncResults
        }
      };

    } catch (error) {
      this.logger.error('❌ Calendar sync error:', error);
      throw new InternalServerErrorException('Failed to sync calendar events');
    }
  }

  /**
   * Sync calendar events for a single user identified by email.
   */
  async syncEventsForUserByEmail(email: string): Promise<{
    success: boolean;
    message: string;
    data: {
      totalProcessed: number;
      syncResults: any[];
    };
  }> {
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('Email is required');
    }

    try {
      this.logger.log(`🔄 Starting calendar sync for user: ${normalizedEmail}`);

      const user = await this.userModel.findOne({ email: normalizedEmail }).exec();
      if (!user) {
        throw new NotFoundException(`User not found for email: ${normalizedEmail}`);
      }

      const connectors = await this.connectorModel.find({ userId: user._id }).exec();

      if (!connectors || connectors.length === 0) {
        return {
          success: true,
          message: `No calendar connectors found for ${normalizedEmail}`,
          data: {
            totalProcessed: 0,
            syncResults: []
          }
        };
      }

      this.logger.log(`📊 Found ${connectors.length} connector(s) for ${normalizedEmail}`);

      const { totalProcessed, syncResults } = await this.runConnectorSync(connectors);

      this.logger.log(`✅ Sync completed for ${normalizedEmail}. Processed ${totalProcessed} active connector(s)`);

      return {
        success: true,
        message: `Calendar sync completed for ${normalizedEmail}. Processed ${totalProcessed} active connectors.`,
        data: {
          totalProcessed,
          syncResults
        }
      };
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      this.logger.error(`❌ Calendar sync error for ${normalizedEmail}:`, error);
      throw new InternalServerErrorException('Failed to sync calendar events for user');
    }
  }

  /**
   * Fetch (do NOT persist) calendar events for a single user identified by email,
   * using whichever connector is currently linked to that user (orange/microsoft/google).
   */
  async fetchConnectorEventsForUserByEmail(email: string): Promise<{
    success: boolean;
    message: string;
    data: {
      connectorType: string;
      events: any[];
    };
  }> {
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail) {
      throw new BadRequestException('Email is required');
    }

    try {
      this.logger.log(`🔎 Fetching connector calendar events (no DB write) for user: ${normalizedEmail}`);

      const user = await this.userModel.findOne({ email: normalizedEmail }).exec();
      if (!user) {
        throw new NotFoundException(`User not found for email: ${normalizedEmail}`);
      }

      const connector = await this.connectorModel.findOne({ userId: user._id }).exec();

      if (!connector || connector.connector_name === 'none') {
        return {
          success: true,
          message: `No calendar connector linked for ${normalizedEmail}`,
          data: { connectorType: connector?.connector_name || 'none', events: [] }
        };
      }

      const { result, processed } = await this.processConnectorSync(connector, true);

      if (!processed) {
        return {
          success: true,
          message: result?.message || `Connector ${connector.connector_name} is inactive or not implemented`,
          data: { connectorType: connector.connector_name, events: [] }
        };
      }

      return {
        success: true,
        message: result.message,
        data: {
          connectorType: connector.connector_name,
          events: result.eventsData || []
        }
      };
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof NotFoundException) {
        throw error;
      }
      this.logger.error(`❌ Fetch connector events error for ${normalizedEmail}:`, error);
      throw new InternalServerErrorException('Failed to fetch calendar events for user');
    }
  }

  private async runConnectorSync(connectors: Connector[]): Promise<{
    totalProcessed: number;
    syncResults: any[];
  }> {
    const syncResults: any[] = [];
    let totalProcessed = 0;

    for (const connector of connectors) {
      try {
        this.logger.log(`🔗 Processing connector: ${connector.connector_name} for user: ${connector.userId}`);

        const { result, processed } = await this.processConnectorSync(connector);
        if (processed) {
          totalProcessed++;
        }
        syncResults.push(result);
      } catch (connectorError) {
        this.logger.error(`❌ Error processing connector ${connector.connector_name}:`, connectorError);
        syncResults.push({
          connectorType: connector.connector_name,
          userId: connector.userId.toString(),
          status: 'error',
          message: connectorError.message || 'Unknown error occurred'
        });
      }
    }

    return { totalProcessed, syncResults };
  }

  private async processConnectorSync(connector: Connector, dryRun = false): Promise<{
    result: any;
    processed: boolean;
  }> {
    let result;
    let processed = false;

    switch (connector.connector_name) {
      case 'orange':
        if (connector.connector_creds?.orange?.isActive && connector.connector_creds?.orange?.isValid) {
          result = await this.syncOrangeCalendarEvents(connector, dryRun);
          processed = true;
        } else {
          this.logger.warn(`⚠️ Orange connector inactive/invalid for user: ${connector.userId}`);
          result = {
            connectorType: 'orange',
            userId: connector.userId.toString(),
            status: 'skipped',
            message: 'Connector inactive or invalid'
          };
        }
        break;

      case 'ovh':
        this.logger.log(`🔧 OVH connector found for user ${connector.userId} - Not implemented yet`);
        result = {
          connectorType: 'ovh',
          userId: connector.userId.toString(),
          status: 'not_implemented',
          message: 'OVH connector sync not implemented yet'
        };
        break;

      case 'microsoft':
        if (connector.connector_creds?.microsoft?.isActive && connector.connector_creds?.microsoft?.isValid) {
          result = await this.syncMicrosoftCalendarEvents(connector, dryRun);
          processed = true;
        } else {
          this.logger.warn(`⚠️ Microsoft connector inactive/invalid for user: ${connector.userId}`);
          result = {
            connectorType: 'microsoft',
            userId: connector.userId.toString(),
            status: 'skipped',
            message: 'Connector inactive or invalid'
          };
        }
        break;

      case 'google':
        if (connector.connector_creds?.google?.isActive && connector.connector_creds?.google?.isValid) {
          result = await this.syncGoogleCalendarEvents(connector, dryRun);
          processed = true;
        } else {
          this.logger.warn(`⚠️ Google connector inactive/invalid for user: ${connector.userId}`);
          result = {
            connectorType: 'google',
            userId: connector.userId.toString(),
            status: 'skipped',
            message: 'Connector inactive or invalid'
          };
        }
        break;

      default:
        this.logger.warn(`❓ Unknown connector type: ${connector.connector_name}`);
        result = {
          connectorType: connector.connector_name,
          userId: connector.userId.toString(),
          status: 'unknown',
          message: 'Unknown connector type'
        };
    }

    return { result, processed };
  }

  /**
   * Sync events from Orange Mail calendar
   * @param dryRun - when true, only fetches and parses events without writing to the database
   */
  private async syncOrangeCalendarEvents(connector: any, dryRun = false): Promise<any> {
    try {
      this.logger.log(`🍊 Starting Orange calendar sync for user: ${connector.userId}`);

      const orangeCreds = connector.connector_creds.orange;
      if (!orangeCreds?.username || !orangeCreds?.password) {
        throw new Error('Missing Orange credentials');
      }

      const decryptedPassword = EncryptionService.decrypt(orangeCreds.password);
      this.logger.log(`📂 Fetching events via tsdav for user: ${connector.userId}`);

      // ── Use tsdav to fetch calendars and events ──────────────────────────────
      const now = new Date();
      const rangeStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const rangeEnd = new Date(now.getFullYear(), now.getMonth() + 6, 0);

      const davClient = await createDAVClient({
        serverUrl: 'https://caldav.orange.fr',
        credentials: { username: orangeCreds.username, password: decryptedPassword },
        authMethod: 'Basic',
        defaultAccountType: 'caldav',
      });

      const calendars = await davClient.fetchCalendars();
      console.log(`📂 tsdav fetchCalendars response:`, calendars);
      this.logger.log(`📋 tsdav found ${calendars.length} calendar(s): ${calendars.map(c => c.displayName).join(', ')}`);

      if (calendars.length === 0) {
        this.logger.log(`📭 No calendars found for user: ${connector.userId}`);
        return { connectorType: 'orange', userId: connector.userId.toString(), status: 'success', message: 'No calendars found', eventsSynced: 0 };
      }

      const allIcsData: string[] = [];
      for (const cal of calendars) {
        this.logger.log(`📅 Fetching events from calendar: ${cal.displayName} (${cal.url})`);

        // Try 1: with time-range filter
        try {
          console.log('range', rangeStart.toISOString(), rangeEnd.toISOString());
          const calObjects = await davClient.fetchCalendarObjects({
            calendar: cal,
            timeRange: { start: rangeStart.toISOString(), end: rangeEnd.toISOString() },
          });
          this.logger.log(`📄 Got ${calObjects.length} event object(s) from ${cal.displayName} (with time-range)`);
          for (const obj of calObjects) {
            if (obj.data) {
              this.logger.log(`📄 Event data snippet: ${obj.data.substring(0, 200)}`);
              allIcsData.push(obj.data);
            }
          }
          continue; // success — move to next calendar
        } catch (calErr) {
          this.logger.warn(`⚠️ fetchCalendarObjects (with time-range) failed: ${calErr.message}`);
        }

        // Try 2: without time-range (fetches all events — maybe server rejects time-range)
        try {
          const calObjectsAll = await davClient.fetchCalendarObjects({ calendar: cal });
          this.logger.log(`📄 Got ${calObjectsAll.length} event object(s) from ${cal.displayName} (no time-range)`);
          for (const obj of calObjectsAll) {
            if (obj.data) {
              this.logger.log(`📄 Event data snippet: ${obj.data.substring(0, 200)}`);
              allIcsData.push(obj.data);
            }
          }
          if (calObjectsAll.length === 0) {
            this.logger.warn(`⚠️ Calendar "${cal.displayName}" appears to be empty (0 objects returned without filter)`);
          }
        } catch (calErr2) {
          this.logger.warn(`⚠️ fetchCalendarObjects (no time-range) also failed: ${calErr2.message}`);
        }
      }

      let responseText: string | null = allIcsData.length > 0 ? allIcsData.join('\n') : null;

      const authHeader = `Basic ${Buffer.from(`${orangeCreds.username}:${decryptedPassword}`).toString('base64')}`;
      const caldavHeaders = (extra: Record<string, string> = {}) => ({
        'Authorization': authHeader,
        'Content-Type': 'text/xml; charset=utf-8',
        'User-Agent': 'Mozilla/5.0 (compatible) CalDAVSynchronizer/4.4',
        ...extra,
      });

      // ── Fallback diagnostics if tsdav returned nothing ────────────────────
      if (!responseText) {
        const calendar = await this.getOrangeCalendar(orangeCreds.username, decryptedPassword);
        this.logger.log(`📂 tsdav got no events, trying raw fallback on: ${calendar.url}`);

      // ── Diagnostic: plain GET to confirm the URL is reachable ───────────────
      const diagResp = await fetch(calendar.url, { method: 'GET', headers: caldavHeaders() });
      const diagBody = await diagResp.text();
      this.logger.log(`🔎 GET ${calendar.url} → ${diagResp.status}`);
      this.logger.log(`🔎 GET headers: ${JSON.stringify(Object.fromEntries(diagResp.headers.entries()))}`);
      this.logger.log(`🔎 GET body: ${diagBody.substring(0, 800)}`);

      // ── Also try PROPFIND Depth:0 on the calendar URL ───────────────────────
      const diagPropfind = await fetch(calendar.url, {
        method: 'PROPFIND',
        headers: caldavHeaders({ 'Depth': '0' }),
        body: `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>`,
      });
      const diagPfBody = await diagPropfind.text();
      this.logger.log(`🔎 PROPFIND Depth:0 ${calendar.url} → ${diagPropfind.status}`);
      this.logger.log(`🔎 PROPFIND Depth:0 body: ${diagPfBody.substring(0, 800)}`);

      // Build a 6-month time-range window (used for client-side filtering)
      const now = new Date();

      // Orange's backend may require the literal @ in the URL (not %40) for REPORT/Depth:1
      const calendarUrlRaw = calendar.url.replace('%40', '@');

      let responseText: string | null = null;

      // ── Attempt 1: REPORT calendar-query (encoded URL) ───────────────────
      const reportBody = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT"/>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;

      const reportResp = await fetch(calendar.url, {
        method: 'REPORT',
        headers: caldavHeaders({ 'Depth': '1' }),
        body: reportBody,
      });
      this.logger.log(`📡 REPORT (encoded URL) → ${reportResp.status}`);
      if (reportResp.status === 207 || reportResp.status === 200) {
        responseText = await reportResp.text();
        this.logger.log(`📡 REPORT OK body snippet: ${responseText.substring(0, 400)}`);
      }

      // ── Attempt 2: REPORT calendar-query (raw @ URL) ─────────────────────
      if (!responseText) {
        const reportResp2 = await fetch(calendarUrlRaw, {
          method: 'REPORT',
          headers: caldavHeaders({ 'Depth': '1' }),
          body: reportBody,
        });
        this.logger.log(`📡 REPORT (raw @ URL) → ${reportResp2.status}`);
        if (reportResp2.status === 207 || reportResp2.status === 200) {
          responseText = await reportResp2.text();
          this.logger.log(`📡 REPORT raw@ OK body snippet: ${responseText.substring(0, 400)}`);
        }
      }

      // ── Attempt 3: DAV sync-collection REPORT ───────────────────────────
      if (!responseText) {
        const syncBody = `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:sync-token/>
  <D:sync-level>1</D:sync-level>
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
</D:sync-collection>`;
        for (const url of [calendar.url, calendarUrlRaw]) {
          const syncResp = await fetch(url, {
            method: 'REPORT',
            headers: caldavHeaders({ 'Depth': '1' }),
            body: syncBody,
          });
          this.logger.log(`📡 sync-collection REPORT (${url === calendarUrlRaw ? 'raw@' : 'encoded'}) → ${syncResp.status}`);
          if (syncResp.status === 207 || syncResp.status === 200) {
            responseText = await syncResp.text();
            this.logger.log(`📡 sync-collection OK body snippet: ${responseText.substring(0, 400)}`);
            break;
          } else {
            const body = await syncResp.text();
            this.logger.warn(`📡 sync-collection ${syncResp.status} body: ${body.substring(0, 300)}`);
          }
        }
      }

      // ── Attempt 4: PROPFIND Depth:1 on UUID (encoded + raw) ─────────────
      if (!responseText) {
        const pfBody = `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/><D:resourcetype/><D:getcontenttype/></D:prop></D:propfind>`;
        for (const url of [calendar.url, calendarUrlRaw]) {
          const pfResp = await fetch(url, {
            method: 'PROPFIND',
            headers: caldavHeaders({ 'Depth': '1' }),
            body: pfBody,
          });
          this.logger.log(`📡 PROPFIND Depth:1 (${url === calendarUrlRaw ? 'raw@' : 'encoded'}) → ${pfResp.status}`);
          if (pfResp.status === 207 || pfResp.status === 200) {
            const pfText = await pfResp.text();
            this.logger.log(`📡 PROPFIND Depth:1 OK body snippet: ${pfText.substring(0, 600)}`);
            const blocks = pfText.match(/<[^:>]*:?response[^>]*>[\s\S]*?<\/[^:>]*:?response>/gi) || [];
            const icsHrefs: string[] = [];
            for (const block of blocks) {
              if (/<[^:>]*:?collection[^>]*\/>/i.test(block)) continue;
              const m = block.match(/<[^:>]*:?href[^>]*>\s*([^\s<]+)\s*<\/[^:>]*:?href>/i);
              if (m) icsHrefs.push(m[1]);
            }
            this.logger.log(`📋 PROPFIND Depth:1 found ${icsHrefs.length} event resource(s): ${icsHrefs.slice(0, 5).join(', ')}`);
            if (icsHrefs.length > 0) {
              const parts: string[] = [];
              for (const href of icsHrefs) {
                const fullUrl = href.startsWith('http') ? href : `https://caldav.orange.fr${href}`;
                const getEvt = await fetch(fullUrl, { headers: caldavHeaders() });
                this.logger.log(`📡 GET event ${fullUrl} → ${getEvt.status}`);
                if (getEvt.ok) parts.push(await getEvt.text());
              }
              if (parts.length > 0) { responseText = parts.join('\n'); break; }
            }
          } else {
            this.logger.warn(`📡 PROPFIND Depth:1 ${pfResp.status}`);
          }
        }
      }
      } // end if (!responseText) fallback block

      if (!responseText) {
        this.logger.log(`📭 No events found for user: ${connector.userId}`);
        return { connectorType: 'orange', userId: connector.userId.toString(), status: 'success', message: 'No events found to sync', eventsSynced: 0 };
      }

      // ── Parse events from the response ─────────────────────────────────────
      const currentDate = new Date();
      const currentMonth = currentDate.getMonth() + 1;
      const currentYear  = currentDate.getFullYear();
      const nextMonth       = currentDate.getMonth() + 2; const nextMonthYear       = nextMonth > 12       ? currentYear + 1 : currentYear; const adjNextMonth       = nextMonth > 12       ? nextMonth - 12       : nextMonth;
      const monthAfterNext  = currentDate.getMonth() + 3; const monthAfterNextYear  = monthAfterNext > 12  ? currentYear + 1 : currentYear; const adjMonthAfterNext  = monthAfterNext > 12  ? monthAfterNext - 12  : monthAfterNext;

      const events: any[] = [];

      // If the response contains inline <C:calendar-data> (REPORT result), parse each block
      const calDataBlocks = responseText.match(/<[^:>]*:?calendar-data[^>]*>([\s\S]*?)<\/[^:>]*:?calendar-data>/gi) || [];
      if (calDataBlocks.length > 0) {
        this.logger.log(`📋 Parsing ${calDataBlocks.length} inline calendar-data block(s)`);
        for (const block of calDataBlocks) {
          const ics = block
            .replace(/<[^:>]*:?calendar-data[^>]*>/i, '')
            .replace(/<\/[^:>]*:?calendar-data>/i, '')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
            .trim();
          if (!ics.includes('VEVENT')) continue;
          const info = this.extractBasicEventInfo(ics);
          if (info?.startDate) {
            const d = new Date(info.startDate);
            const m = d.getMonth() + 1, y = d.getFullYear();
            if ((m === currentMonth && y === currentYear) || (m === adjNextMonth && y === nextMonthYear) || (m === adjMonthAfterNext && y === monthAfterNextYear)) {
              events.push(info);
            }
          }
        }
      } else {
        // Plain ICS text (individual GET fallback)
        const icsBlocks = responseText.split('BEGIN:VCALENDAR').filter(b => b.includes('VEVENT'));
        for (const block of icsBlocks) {
          const ics = 'BEGIN:VCALENDAR' + block;
          const info = this.extractBasicEventInfo(ics);
          if (info?.startDate) {
            const d = new Date(info.startDate);
            const m = d.getMonth() + 1, y = d.getFullYear();
            if ((m === currentMonth && y === currentYear) || (m === adjNextMonth && y === nextMonthYear) || (m === adjMonthAfterNext && y === monthAfterNextYear)) {
              events.push(info);
            }
          }
        }
      }

      if (events.length === 0) {
        return { connectorType: 'orange', userId: connector.userId.toString(), status: 'success', message: 'No events found to sync (current + next 2 months)', eventsSynced: 0 };
      }

      if (dryRun) {
        return { connectorType: 'orange', userId: connector.userId.toString(), status: 'success', message: `Fetched ${events.length} events`, eventsSynced: 0, eventsData: events };
      }

      const syncedEvents = await this.saveEventsToDatabase(events, connector.userId, 'orange');
      this.logger.log(`✅ Successfully synced ${syncedEvents} events from Orange calendar`);
      return { connectorType: 'orange', userId: connector.userId.toString(), status: 'success', message: `Successfully synced ${syncedEvents} events`, eventsSynced: syncedEvents, eventsData: events };

    } catch (error) {
      this.logger.error(`❌ Orange calendar sync error for user ${connector.userId}:`, error);
      throw error;
    }
  }

  /**
   * Sync events from Google Calendar
   * @param dryRun - when true, only fetches and parses events without writing to the database
   */
  private async syncGoogleCalendarEvents(connector: any, dryRun = false): Promise<any> {
    try {
      this.logger.log(`🔵 Starting Google Calendar sync for user: ${connector.userId}`);

      const googleCreds = connector.connector_creds.google;
      if (!googleCreds?.accessToken || !googleCreds?.refreshToken) {
        throw new Error('Missing Google credentials');
      }

      // Check if token needs refresh (5 minute buffer)
      const now = new Date();
      const expiresAt = new Date(googleCreds.expiresAt);
      const bufferTime = 5 * 60 * 1000; // 5 minutes

      let accessToken = googleCreds.accessToken;

      if (now.getTime() > (expiresAt.getTime() - bufferTime)) {
        this.logger.log('🔄 Google token expired, refreshing...');

        // Refresh token logic
        const refreshed = await this.refreshGoogleTokenForSync(connector);
        if (!refreshed) {
          throw new Error('Failed to refresh Google access token');
        }
        accessToken = refreshed;
      }

      // Get current month + next 2 months date range (3 months total)
      const currentDate = new Date();
      const firstDayOfCurrentMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
      const lastDayOfNextMonth = new Date(currentDate.getFullYear(), currentDate.getMonth() + 3, 0, 23, 59, 59);

      // Fetch events from Google Calendar API (Paris window converted to ISO)
      const timeMin = firstDayOfCurrentMonth.toISOString();
      const timeMax = lastDayOfNextMonth.toISOString();

      this.logger.log(`📅 Fetching Google Calendar events (current + next 2 months):`);
      this.logger.log(`   📆 Date Range: ${firstDayOfCurrentMonth.toLocaleDateString('fr-FR')} to ${lastDayOfNextMonth.toLocaleDateString('fr-FR')}`);
      this.logger.log(`   🌐 ISO Range: ${timeMin} to ${timeMax}`);

      // Fetch all Google events with pagination to avoid missing events
      const googleEvents = await this.fetchAllGoogleEvents(accessToken, timeMin, timeMax);

      if (googleEvents.length === 0) {
        this.logger.log(`📭 No events found in Google Calendar for user: ${connector.userId}`);
        return {
          connectorType: 'google',
          userId: connector.userId.toString(),
          status: 'success',
          message: 'No events found to sync (current + next 2 months)',
          eventsSynced: 0
        };
      }

      this.logger.log(`📊 Found ${googleEvents.length} raw event(s) in Google Calendar`);

      // Strip out Google Tasks and cancelled items before any further processing.
      // Google Tasks scheduled to a time appear as eventType='focusTime' with a
      // focusTimeProperties field and a description linking to tasks.google.com.
      // Filtering here (not just in the parser) ensures that task IDs are excluded
      // from liveExternalIds so previously-synced tasks get pruned from the DB.
      const isGoogleTask = (e: any): boolean => {
        if (e.kind === 'tasks#task' || e.eventType === 'task') return true;
        if (e.description && e.description.includes('tasks.google.com')) return true;
        if (e.focusTimeProperties) return true;
        return false;
      };
      const calendarEventsOnly = googleEvents.filter(e =>
        !isGoogleTask(e) &&
        e.status !== 'cancelled'
      );
      this.logger.log(`📊 After filtering tasks/cancelled: ${calendarEventsOnly.length} event(s) remain`);

      // Parse Google Calendar events to our format
      const events: any[] = [];
      for (const gEvent of calendarEventsOnly) {
        try {
          const parsedEvents = this.parseGoogleCalendarEvent(gEvent);
          if (parsedEvents) {
            // parseGoogleCalendarEvent now returns an array of events (for multi-day support)
            const eventsArray = Array.isArray(parsedEvents) ? parsedEvents : [parsedEvents];
            for (const eventInfo of eventsArray) {
              events.push(eventInfo);
              this.logger.log(`✅ Parsed: ${eventInfo.title} on ${eventInfo.startDate} at ${eventInfo.startTimeFormatted}`);
            }
          }
        } catch (parseError) {
          this.logger.warn(`⚠️ Error parsing Google event: ${parseError.message}`);
        }
      }

      this.logger.log(`📋 Successfully parsed ${events.length} out of ${calendarEventsOnly.length} events`);

      if (events.length === 0) {
        return {
          connectorType: 'google',
          userId: connector.userId.toString(),
          status: 'success',
          message: 'No valid events found to sync (current + next 2 months)',
          eventsSynced: 0
        };
      }

      if (dryRun) {
        return {
          connectorType: 'google',
          userId: connector.userId.toString(),
          status: 'success',
          message: `Fetched ${events.length} events`,
          eventsSynced: 0,
          eventsData: events
        };
      }

      // Save events to database with conflict prevention
      const syncedEvents = await this.saveEventsToDatabase(events, connector.userId, 'google');

      // Remove any events in our DB that no longer exist in Google Calendar.
      // Use the filtered list so previously-synced task events are pruned.
      const liveExternalIds = calendarEventsOnly.map(e => e.id).filter(Boolean);
      const deletedCount = await this.pruneDeletedExternalEvents(connector.userId, 'google', liveExternalIds);
      if (deletedCount > 0) {
        this.logger.log(`🗑️ Pruned ${deletedCount} event(s) deleted from Google Calendar`);
      }

      this.logger.log(`✅ Successfully synced ${syncedEvents} events from Google Calendar`);

      return {
        connectorType: 'google',
        userId: connector.userId.toString(),
        status: 'success',
        message: `Successfully synced ${syncedEvents} events`,
        eventsSynced: syncedEvents,
        eventsData: events
      };

    } catch (error) {
      this.logger.error(`❌ Google Calendar sync error for user ${connector.userId}:`, error);
      throw error;
    }
  }

  /**
   * Fetch all Google events with pagination (handles nextPageToken)
   */
  private async fetchAllGoogleEvents(
    accessToken: string,
    timeMin: string,
    timeMax: string
  ): Promise<any[]> {
    const eventsUrl = `https://www.googleapis.com/calendar/v3/calendars/primary/events`;
    let pageToken: string | undefined = undefined;
    const allEvents: any[] = [];

    do {
      const response = await axios.get(eventsUrl, {
        params: {
          timeMin,
          timeMax,
          singleEvents: true,
          orderBy: 'startTime',
          maxResults: 2500,
          pageToken
        },
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        },
        timeout: 15000,
        family: 4,
        proxy: false
      });

      const data = response.data || {};
      if (Array.isArray(data.items) && data.items.length) {
        allEvents.push(...data.items);
      }
      pageToken = data.nextPageToken;
    } while (pageToken);

    this.logger.log(`🔵 Google pagination gathered ${allEvents.length} event(s)`);
    return allEvents;
  }

  /**
   * Parse Google Calendar event to our event format
   */
  private parseGoogleCalendarEvent(gEvent: any): any[] | null {
    try {
      // Skip Google Tasks and cancelled events.
      // Tasks appear as eventType='focusTime' with focusTimeProperties and a
      // tasks.google.com link in the description — NOT as eventType='task'.
      const isTask =
        gEvent.kind === 'tasks#task' ||
        gEvent.eventType === 'task' ||
        !!(gEvent.description && gEvent.description.includes('tasks.google.com')) ||
        !!gEvent.focusTimeProperties;
      if (isTask || gEvent.status === 'cancelled') {
        this.logger.log(`⏭️ Skipping Google task/cancelled: ${gEvent.summary || gEvent.title}`);
        return null;
      }

      const eventInfo: any = {};

      // Extract event title
      eventInfo.title = gEvent.summary || 'Untitled Event';

      // Extract event ID (base ID for multi-day events)
      eventInfo.uid = gEvent.id;

      // Extract description
      eventInfo.description = gEvent.description || '';

      // Extract start time and date
      const start = gEvent.start?.dateTime || gEvent.start?.date;
      const end = gEvent.end?.dateTime || gEvent.end?.date;

      if (!start) {
        this.logger.warn('⚠️ Google event missing start time');
        return null;
      }

      // Check if all-day event
      eventInfo.isAllDay = !!gEvent.start?.date; // If 'date' is used instead of 'dateTime', it's all-day

      if (eventInfo.isAllDay) {
        // All-day event - check if it spans multiple days
        const startDate = new Date(start);
        const endDate = new Date(end);
        
        // Calculate number of days (Google Calendar end date is exclusive for all-day events)
        const daysDiff = Math.ceil((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
        
        if (daysDiff > 1) {
          // Multi-day event - create separate events for each day
          this.logger.log(`📅 Multi-day event detected: ${eventInfo.title} spans ${daysDiff} days`);
          const events: any[] = [];
          
          for (let i = 0; i < daysDiff; i++) {
            const currentDate = new Date(startDate);
            currentDate.setDate(startDate.getDate() + i);
            
            const dayEvent = {
              ...eventInfo,
              uid: `${eventInfo.uid}_day${i + 1}`, // Unique ID for each day
              startDate: currentDate.toISOString().split('T')[0],
              startTimeFormatted: '00:00',
              endTimeFormatted: '23:59',
              isAllDay: true
            };
            
            events.push(dayEvent);
          }
          
          return events;
        } else {
          // Single day all-day event
          eventInfo.startDate = startDate.toISOString().split('T')[0];
          eventInfo.startTimeFormatted = '00:00';
          eventInfo.endTimeFormatted = '23:59';
        }
      } else {
        // Timed event - parse datetime
        const startDate = new Date(start);
        const endDate = new Date(end);

        // Convert to Paris timezone
        const parisFormatter = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Paris',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        });

        const startParts = parisFormatter.formatToParts(startDate);
        const startPartsMap = startParts.reduce((acc, part) => {
          acc[part.type] = part.value;
          return acc;
        }, {} as any);

        const endParts = parisFormatter.formatToParts(endDate);
        const endPartsMap = endParts.reduce((acc, part) => {
          acc[part.type] = part.value;
          return acc;
        }, {} as any);

        eventInfo.startDate = `${startPartsMap.year}-${startPartsMap.month}-${startPartsMap.day}`;
        eventInfo.startTimeFormatted = `${startPartsMap.hour}:${startPartsMap.minute}`;
        eventInfo.endTimeFormatted = `${endPartsMap.hour}:${endPartsMap.minute}`;
        eventInfo.startTimeLocal = eventInfo.startTimeFormatted;
        eventInfo.startDateLocal = eventInfo.startDate;
        eventInfo.timezone = 'Europe/Paris';
      }

      // Log parsed event
      this.logger.log(`📋 Parsed Google event: ${eventInfo.title} on ${eventInfo.startDate} at ${eventInfo.startTimeFormatted} - ${eventInfo.endTimeFormatted}`);

      return [eventInfo]; // Return array for consistency

    } catch (error) {
      this.logger.warn('⚠️ Error parsing Google Calendar event:', error);
      return null;
    }
  }

  /**
   * Refresh Google token specifically for sync operations
   */
  private async refreshGoogleTokenForSync(connector: any): Promise<string | null> {
    try {
      const googleCreds = connector.connector_creds.google;

      if (!googleCreds?.refreshToken) {
        throw new Error('Missing Google refresh token');
      }

      // Note: We need ConfigService injected for this
      // For now, use environment variables directly or pass from the main service
      const clientId = process.env.GOOGLE_CLIENT_ID;
      const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        throw new Error('Google OAuth credentials are not configured');
      }

      const refreshToken = googleCreds.refreshToken;

      // Exchange refresh token for new access token
      const tokenUrl = 'https://oauth2.googleapis.com/token';

      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      });

      // Use axios instead of fetch for better network compatibility
      const response = await axios.post(tokenUrl, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: 10000, // 10 second timeout
        family: 4,
        proxy: false
      });

      const tokenData = response.data;

      if (!tokenData || !tokenData.access_token) {
        this.logger.error('❌ Google token refresh failed: Invalid response', tokenData);
        // Mark connector as invalid
        connector.connector_creds.google.isValid = false;
        await connector.save();
        return null;
      }

      // Update access token in database
      const newExpiresAt = new Date(Date.now() + (tokenData.expires_in * 1000));

      connector.connector_creds.google.accessToken = tokenData.access_token;
      connector.connector_creds.google.expiresIn = tokenData.expires_in;
      connector.connector_creds.google.expiresAt = newExpiresAt;
      connector.connector_creds.google.isValid = true;

      // Keep existing refresh token if not provided
      if (tokenData.refresh_token) {
        connector.connector_creds.google.refreshToken = tokenData.refresh_token;
      }

      await connector.save();

      this.logger.log('✅ Google token refreshed successfully for sync');
      return tokenData.access_token;

    } catch (error) {
      this.logger.error('❌ Error refreshing Google token for sync:', error);

      // Mark connector as invalid if authentication failed
      if (error.response?.status === 401 || error.response?.status === 400) {
        try {
          connector.connector_creds.google.isValid = false;
          await connector.save();
          this.logger.warn('⚠️ Marked Google connector as invalid due to auth failure');
        } catch (saveError) {
          this.logger.error('❌ Failed to mark connector as invalid:', saveError);
        }
      }

      return null;
    }
  }

  /**
   * Sync events from Microsoft Calendar
   */
  private async syncMicrosoftCalendarEvents(connector: any, dryRun = false): Promise<any> {
    try {
      this.logger.log(`🟦 Starting Microsoft Calendar sync for user: ${connector.userId}`);

      const microsoftCreds = connector.connector_creds.microsoft;
      if (!microsoftCreds?.accessToken || !microsoftCreds?.refreshToken) {
        throw new Error('Missing Microsoft credentials');
      }

      // Check if token needs refresh (5 minute buffer)
      const now = new Date();
      const expiresAt = new Date(microsoftCreds.expiresAt);
      const bufferTime = 5 * 60 * 1000; // 5 minutes

      let accessToken = microsoftCreds.accessToken;

      if (now.getTime() > (expiresAt.getTime() - bufferTime)) {
        this.logger.log('🔄 Microsoft token expired, refreshing...');

        // Refresh token logic
        const refreshed = await this.refreshMicrosoftTokenForSync(connector);
        if (!refreshed) {
          throw new Error('Failed to refresh Microsoft access token');
        }
        accessToken = refreshed;
      }

      // Get current month + next 2 months date range (3 months total)
      const currentDate = new Date();
      const firstDayOfCurrentMonth = new Date(currentDate.getFullYear(), currentDate.getMonth(), 1);
      const lastDayOfNextMonth = new Date(currentDate.getFullYear(), currentDate.getMonth() + 3, 0, 23, 59, 59);

      // Graph treats start/end without offset as UTC — always send explicit Paris offset
      const startDateTime = this.formatDateTimeWithTimezoneOffset(
        firstDayOfCurrentMonth,
        'Europe/Paris',
        '00:00:00',
      );
      const endDateTime = this.formatDateTimeWithTimezoneOffset(
        lastDayOfNextMonth,
        'Europe/Paris',
        '23:59:59',
      );

      this.logger.log(`📅 Fetching Microsoft Calendar events from ${startDateTime} to ${endDateTime} (current + next 2 months, all calendars)`);

      // Fetch from every user calendar (default + secondary/holiday), deduped by event.id
      const microsoftEvents = await this.fetchAllMicrosoftEvents(accessToken, startDateTime, endDateTime);

      if (microsoftEvents.length === 0) {
        this.logger.log(`📭 No events found in Microsoft Calendar for user: ${connector.userId}`);
        return {
          connectorType: 'microsoft',
          userId: connector.userId.toString(),
          status: 'success',
          message: 'No events found to sync (current + next 2 months)',
          eventsSynced: 0
        };
      }

      this.logger.log(`📊 Found ${microsoftEvents.length} unique event(s) across all Microsoft calendars`);

      // Parse every returned item — no filtering by showAs / type / isCancelled
      const events: any[] = [];
      for (const msEvent of microsoftEvents) {
        try {
          const parsedEvents = this.parseMicrosoftCalendarEvent(msEvent);
          if (parsedEvents) {
            const eventsArray = Array.isArray(parsedEvents) ? parsedEvents : [parsedEvents];
            events.push(...eventsArray);
          }
        } catch (parseError) {
          this.logger.warn(`⚠️ Error parsing Microsoft event: ${parseError.message}`);
        }
      }

      if (events.length === 0) {
        return {
          connectorType: 'microsoft',
          userId: connector.userId.toString(),
          status: 'success',
          message: 'No valid events found to sync (current + next 2 months)',
          eventsSynced: 0
        };
      }

      if (dryRun) {
        return {
          connectorType: 'microsoft',
          userId: connector.userId.toString(),
          status: 'success',
          message: `Fetched ${events.length} events`,
          eventsSynced: 0,
          eventsData: events
        };
      }

      // Save events to database with conflict prevention
      const syncedEvents = await this.saveEventsToDatabase(events, connector.userId, 'microsoft');

      // Prune using the full deduped fetch (all calendars), not default-calendar-only
      const liveExternalIds = microsoftEvents.map((e: any) => e.id).filter(Boolean);
      const deletedCount = await this.pruneDeletedExternalEvents(connector.userId, 'microsoft', liveExternalIds);
      if (deletedCount > 0) {
        this.logger.log(`🗑️ Pruned ${deletedCount} event(s) deleted from Microsoft Calendar`);
      }

      this.logger.log(`✅ Successfully synced ${syncedEvents} events from Microsoft Calendar`);

      return {
        connectorType: 'microsoft',
        userId: connector.userId.toString(),
        status: 'success',
        message: `Successfully synced ${syncedEvents} events`,
        eventsSynced: syncedEvents,
        eventsData: events
      };

    } catch (error) {
      this.logger.error(`❌ Microsoft Calendar sync error for user ${connector.userId}:`, error);
      throw error;
    }
  }

  /**
   * Format date/time for a specific timezone as YYYY-MM-DDTHH:mm:ss (no timezone suffix)
   * Useful for Microsoft Graph calendarView when using Prefer: outlook.timezone
   */
  private formatDateTimeForTimezone(date: Date, timezone: string, time: string): string {
    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      });
      const parts = formatter.formatToParts(date);
      const map = parts.reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {} as any);
      return `${map.year}-${map.month}-${map.day}T${time}`;
    } catch {
      // Fallback to ISO date components if formatter fails
      const y = date.getFullYear();
      const m = String(date.getMonth() + 1).padStart(2, '0');
      const d = String(date.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}T${time}`;
    }
  }

  /**
   * Format date/time with an explicit IANA timezone offset for Graph query params.
   * Graph treats startDateTime/endDateTime without an offset as UTC.
   */
  private formatDateTimeWithTimezoneOffset(date: Date, timezone: string, time: string): string {
    const local = this.formatDateTimeForTimezone(date, timezone, time);
    const offset = this.getTimezoneOffsetString(date, timezone);
    return `${local}${offset}`;
  }

  /** e.g. "+02:00" or "+01:00" for Europe/Paris on the given date (DST-aware). */
  private getTimezoneOffsetString(date: Date, timezone: string): string {
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        timeZoneName: 'shortOffset',
      });
      const parts = formatter.formatToParts(date);
      const tzName = parts.find((p) => p.type === 'timeZoneName')?.value || 'GMT';
      // "GMT+2", "GMT+02:00", "GMT-5", "GMT"
      const match = tzName.match(/GMT([+-])(\d{1,2})(?::?(\d{2}))?/i);
      if (!match) return '+00:00';
      const sign = match[1];
      const hours = String(parseInt(match[2], 10)).padStart(2, '0');
      const minutes = match[3] || '00';
      return `${sign}${hours}:${minutes}`;
    } catch {
      return '+00:00';
    }
  }

  private getMicrosoftGraphHeaders(accessToken: string) {
    return {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      Prefer: 'outlook.timezone="Europe/Paris"',
    };
  }

  /** List all calendars for the user (paginated). */
  private async fetchMicrosoftCalendars(accessToken: string): Promise<Array<{ id: string; name: string }>> {
    const calendars: Array<{ id: string; name: string }> = [];
    let url: string | null = 'https://graph.microsoft.com/v1.0/me/calendars';

    while (url) {
      const response = await axios.get(url, {
        params: url.includes('calendars') && !url.includes('$skiptoken') && !url.includes('skiptoken')
          ? { $select: 'id,name', $top: 50 }
          : undefined,
        headers: this.getMicrosoftGraphHeaders(accessToken),
        timeout: 15000,
        family: 4,
        proxy: false,
      });

      const data = response.data || {};
      const page = Array.isArray(data.value) ? data.value : [];
      for (const cal of page) {
        if (cal?.id) {
          calendars.push({ id: cal.id, name: cal.name || 'Untitled calendar' });
        }
      }

      url = (data['@odata.nextLink'] as string | undefined) || null;
    }

    return calendars;
  }

  /**
   * Fetch calendarView for one calendar with pagination via @odata.nextLink.
   */
  private async fetchMicrosoftCalendarView(
    accessToken: string,
    calendarId: string,
    startDateTime: string,
    endDateTime: string,
  ): Promise<any[]> {
    const encodedId = encodeURIComponent(calendarId);
    let url: string | null =
      `https://graph.microsoft.com/v1.0/me/calendars/${encodedId}/calendarView`;
    const allEvents: any[] = [];

    while (url) {
      const isInitial = url.includes('/calendarView') && !url.includes('@odata.nextLink') && !url.includes('$skiptoken') && !url.includes('skiptoken');
      const response = await axios.get(url, {
        params: isInitial
          ? {
              startDateTime,
              endDateTime,
              $orderby: 'start/dateTime',
              $top: 1000,
            }
          : undefined,
        headers: this.getMicrosoftGraphHeaders(accessToken),
        timeout: 15000,
        family: 4,
        proxy: false,
      });

      const data = response.data || {};
      const pageEvents = Array.isArray(data.value) ? data.value : [];
      if (pageEvents.length) allEvents.push(...pageEvents);

      url = (data['@odata.nextLink'] as string | undefined) || null;
    }

    return allEvents;
  }

  /**
   * Fetch events from every Microsoft calendar in the window, deduped by event.id.
   */
  private async fetchAllMicrosoftEvents(
    accessToken: string,
    startDateTime: string,
    endDateTime: string
  ): Promise<any[]> {
    let calendars = await this.fetchMicrosoftCalendars(accessToken);

    if (calendars.length === 0) {
      this.logger.warn('⚠️ No Microsoft calendars returned; falling back to default /me/calendarView');
      calendars = [{ id: '', name: 'default' }];
    } else {
      this.logger.log(
        `📆 Microsoft calendars (${calendars.length}): ${calendars.map((c) => c.name).join(', ')}`,
      );
    }

    const byId = new Map<string, any>();

    for (const calendar of calendars) {
      try {
        let pageEvents: any[];
        if (!calendar.id) {
          // Fallback: default calendar view
          pageEvents = await this.fetchMicrosoftDefaultCalendarView(
            accessToken,
            startDateTime,
            endDateTime,
          );
        } else {
          pageEvents = await this.fetchMicrosoftCalendarView(
            accessToken,
            calendar.id,
            startDateTime,
            endDateTime,
          );
        }

        this.logger.log(
          `🟦 Calendar "${calendar.name}": ${pageEvents.length} event(s) in window`,
        );

        for (const event of pageEvents) {
          if (!event?.id) continue;
          if (!byId.has(event.id)) {
            byId.set(event.id, {
              ...event,
              _calendarName: calendar.name,
              _calendarId: calendar.id || null,
            });
          }
        }
      } catch (calError: any) {
        this.logger.warn(
          `⚠️ Failed to fetch calendar "${calendar.name}": ${calError?.message || calError}`,
        );
      }
    }

    const allEvents = Array.from(byId.values());
    this.logger.log(`🟦 Microsoft all-calendars gather: ${allEvents.length} unique event(s)`);
    return allEvents;
  }

  /** Default-calendar fallback when /me/calendars is empty. */
  private async fetchMicrosoftDefaultCalendarView(
    accessToken: string,
    startDateTime: string,
    endDateTime: string,
  ): Promise<any[]> {
    let url: string | null = 'https://graph.microsoft.com/v1.0/me/calendarView';
    const allEvents: any[] = [];

    while (url) {
      const isInitial = url.includes('calendarView') && !url.includes('skiptoken');
      const response = await axios.get(url, {
        params: isInitial
          ? {
              startDateTime,
              endDateTime,
              $orderby: 'start/dateTime',
              $top: 1000,
            }
          : undefined,
        headers: this.getMicrosoftGraphHeaders(accessToken),
        timeout: 15000,
        family: 4,
        proxy: false,
      });

      const data = response.data || {};
      const pageEvents = Array.isArray(data.value) ? data.value : [];
      if (pageEvents.length) allEvents.push(...pageEvents);
      url = (data['@odata.nextLink'] as string | undefined) || null;
    }

    return allEvents;
  }

  /** Add calendar days to a YYYY-MM-DD string without timezone conversion. */
  private addCalendarDays(dateStr: string, days: number): string {
    const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
    const utc = new Date(Date.UTC(y, m - 1, d + days));
    const yy = utc.getUTCFullYear();
    const mm = String(utc.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(utc.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  /** Inclusive calendar-day count for Graph all-day events (end is exclusive). */
  private countExclusiveAllDaySpan(startDateStr: string, endDateStr: string): number {
    const [ys, ms, ds] = startDateStr.split('-').map((n) => parseInt(n, 10));
    const [ye, me, de] = endDateStr.split('-').map((n) => parseInt(n, 10));
    const startUtc = Date.UTC(ys, ms - 1, ds);
    const endUtc = Date.UTC(ye, me - 1, de);
    const diff = Math.round((endUtc - startUtc) / (1000 * 60 * 60 * 24));
    return Math.max(diff, 1);
  }

  /**
   * Parse Microsoft Calendar event to our event format.
   * Syncs every Graph calendar item (any showAs / type / cancelled) that has a start.
   */
  private parseMicrosoftCalendarEvent(msEvent: any): any[] | null {
    try {
      const eventInfo: any = {};

      eventInfo.title = msEvent.subject || 'Untitled Event';
      eventInfo.uid = msEvent.id;
      eventInfo.description = msEvent.bodyPreview || msEvent.body?.content || '';

      const start = msEvent.start?.dateTime;
      const end = msEvent.end?.dateTime;
      const startTimeZone = msEvent.start?.timeZone || 'Europe/Paris';
      const calendarName = msEvent._calendarName || 'unknown';

      this.logger.log(
        `📋 Microsoft raw event "${eventInfo.title}" calendar="${calendarName}" ` +
          `type=${msEvent.type ?? 'n/a'} showAs=${msEvent.showAs ?? 'n/a'} ` +
          `isAllDay=${!!msEvent.isAllDay} isCancelled=${!!msEvent.isCancelled}`,
      );

      if (!start) {
        this.logger.warn(`⚠️ Microsoft event missing start time: ${eventInfo.title}`);
        return null;
      }

      eventInfo.isAllDay = !!msEvent.isAllDay;

      if (eventInfo.isAllDay) {
        // Use string date prefix — never new Date(...).toISOString() (shifts day on non-UTC hosts)
        const startDateStr = String(start).slice(0, 10);
        const endDateStr = end ? String(end).slice(0, 10) : startDateStr;
        const daysCount = this.countExclusiveAllDaySpan(startDateStr, endDateStr);

        if (daysCount > 1) {
          this.logger.log(
            `📅 Multi-day Microsoft event detected: ${eventInfo.title} spans ${daysCount} day(s) (${startDateStr} → exclusive ${endDateStr})`,
          );
          const events: any[] = [];
          for (let i = 0; i < daysCount; i++) {
            events.push({
              ...eventInfo,
              uid: `${eventInfo.uid}_day${i + 1}`,
              startDate: this.addCalendarDays(startDateStr, i),
              startTimeFormatted: '00:00',
              endTimeFormatted: '23:59',
              isAllDay: true,
            });
          }
          return events;
        }

        eventInfo.startDate = startDateStr;
        eventInfo.startTimeFormatted = '00:00';
        eventInfo.endTimeFormatted = '23:59';
      } else {
        // Timed event — parse datetime string directly (Prefer: Europe/Paris)
        const startDateTimeParts = start.split('T');
        const startDatePart = startDateTimeParts[0];
        const startTimePart = (startDateTimeParts[1] || '00:00:00').split('.')[0];

        const endDateTimeParts = (end || start).split('T');
        const endTimePart = (endDateTimeParts[1] || startTimePart).split('.')[0];

        eventInfo.startDate = startDatePart;
        eventInfo.startTimeFormatted = startTimePart.substring(0, 5);
        eventInfo.endTimeFormatted = endTimePart.substring(0, 5);
        eventInfo.startTimeLocal = eventInfo.startTimeFormatted;
        eventInfo.startDateLocal = eventInfo.startDate;
        eventInfo.timezone = startTimeZone;

        this.logger.log(`📋 Microsoft event time: ${start} to ${end} (timezone: ${startTimeZone})`);
      }

      this.logger.log(
        `📋 Parsed Microsoft event: ${eventInfo.title} on ${eventInfo.startDate} at ${eventInfo.startTimeFormatted} - ${eventInfo.endTimeFormatted}`,
      );

      return [eventInfo];
    } catch (error) {
      this.logger.warn('⚠️ Error parsing Microsoft Calendar event:', error);
      return null;
    }
  }

  /**
   * Refresh Microsoft token specifically for sync operations
   */
  private async refreshMicrosoftTokenForSync(connector: any): Promise<string | null> {
    try {
      const microsoftCreds = connector.connector_creds.microsoft;

      if (!microsoftCreds?.refreshToken) {
        throw new Error('Missing Microsoft refresh token');
      }

      const clientId = process.env.MICROSOFT_CLIENT_ID;
      const clientSecret = process.env.MICROSOFT_CLIENT_SECRET;
      const tenantId = process.env.MICROSOFT_TENANT_ID;

      if (!clientId || !clientSecret || !tenantId) {
        throw new Error('Microsoft OAuth credentials are not configured');
      }

      const refreshToken = microsoftCreds.refreshToken;

      // Exchange refresh token for new access token
      const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

      const params = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
        scope: microsoftCreds.scope || 'https://graph.microsoft.com/Calendars.ReadWrite offline_access'
      });

      // Use axios for better network compatibility
      const response = await axios.post(tokenUrl, params.toString(), {
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        timeout: 10000, // 10 second timeout
        family: 4,
        proxy: false
      });

      const tokenData = response.data;

      if (!tokenData || !tokenData.access_token) {
        this.logger.error('❌ Microsoft token refresh failed: Invalid response', tokenData);
        // Mark connector as invalid
        connector.connector_creds.microsoft.isValid = false;
        await connector.save();
        return null;
      }

      // Update access token in database
      const newExpiresAt = new Date(Date.now() + (tokenData.expires_in * 1000));

      connector.connector_creds.microsoft.accessToken = tokenData.access_token;
      connector.connector_creds.microsoft.expiresIn = tokenData.expires_in;
      connector.connector_creds.microsoft.expiresAt = newExpiresAt;
      connector.connector_creds.microsoft.isValid = true;

      // Keep existing refresh token if not provided
      if (tokenData.refresh_token) {
        connector.connector_creds.microsoft.refreshToken = tokenData.refresh_token;
      }

      await connector.save();

      this.logger.log('✅ Microsoft token refreshed successfully for sync');
      return tokenData.access_token;

    } catch (error) {
      this.logger.error('❌ Error refreshing Microsoft token for sync:', error);

      // Mark connector as invalid if authentication failed
      if (error.response?.status === 401 || error.response?.status === 400) {
        try {
          connector.connector_creds.microsoft.isValid = false;
          await connector.save();
          this.logger.warn('⚠️ Marked Microsoft connector as invalid due to auth failure');
        } catch (saveError) {
          this.logger.error('❌ Failed to mark connector as invalid:', saveError);
        }
      }

      return null;
    }
  }

  /**
   * Save events to database with duplicate prevention
   */
  /**
   * Remove external events from our DB that are no longer present in the remote calendar.
   * Only removes events whose externalEventId is NOT in the provided live list.
   * Multi-day all-day expansions use `{baseId}_dayN` — keep those while `baseId` is still live.
   * Booking-linked events (eventType !== 'external') are never touched.
   */
  private async pruneDeletedExternalEvents(
    userId: any,
    source: string,
    liveExternalIds: string[]
  ): Promise<number> {
    try {
      if (!liveExternalIds.length) {
        // If the calendar returned zero events we skip pruning to be safe
        // (could be a temporary API failure — better not to wipe everything)
        return 0;
      }

      const liveIdSet = new Set(liveExternalIds);

      const isLiveExternalId = (externalEventId: string | undefined | null): boolean => {
        if (!externalEventId) return false;
        if (liveIdSet.has(externalEventId)) return true;
        // Expanded multi-day all-day rows: `{baseId}_day1`, `{baseId}_day2`, ...
        const dayMatch = externalEventId.match(/^(.*)_day\d+$/);
        if (dayMatch && liveIdSet.has(dayMatch[1])) return true;
        return false;
      };

      const candidates = await this.eventModel
        .find({
          userId,
          eventType: 'external',
          externalCalendarSource: source,
          externalEventId: { $nin: liveExternalIds },
        })
        .select('_id externalEventId')
        .lean()
        .exec();

      const idsToDelete = candidates
        .filter((event) => !isLiveExternalId(event.externalEventId))
        .map((event) => event._id);

      if (!idsToDelete.length) {
        return 0;
      }

      const result = await this.eventModel.deleteMany({
        _id: { $in: idsToDelete },
      }).exec();

      return result.deletedCount ?? 0;
    } catch (error) {
      this.logger.error(`❌ Error pruning deleted ${source} events:`, error);
      return 0;
    }
  }

  /**
   * Truncate a description to the Event schema's maxlength (1000 chars) so that
   * long HTML/CSS bodies from Outlook/Word (e.g. "JPO", "Fermé") don't silently
   * fail Mongoose validation and get skipped during save.
   */
  private truncateDescription(description: string | undefined | null, maxLength = 1000): string {
    const value = description || '';
    if (value.length <= maxLength) {
      return value;
    }
    return value.substring(0, maxLength - 3) + '...';
  }

  private async saveEventsToDatabase(events: any[], userId: any, source: string): Promise<number> {
    try {
      let savedCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;

      this.logger.log(`💾 Processing ${events.length} events from ${source} for user ${userId}`);
      
      for (const eventInfo of events) {
        try {
          this.logger.log(`🔍 Processing event: ${eventInfo.title} on ${eventInfo.startDate} at ${eventInfo.startTimeFormatted}`);
          
          // Check if event already exists by external event ID (UID)
          const existingExternalEvent = await this.eventModel
            .findOne({
              userId: userId,
              externalEventId: eventInfo.uid,
              externalCalendarSource: source
            })
            .exec();

          // Prepare final times based on source before creating/updating
          let finalEventTime = eventInfo.startTimeFormatted || '00:00';
          let finalEventEndTime = eventInfo.endTimeFormatted || null;
          if (source === 'orange') {
            finalEventTime = this.addHoursToTimeString(eventInfo.startTimeFormatted, 3) || '00:00';
            if (eventInfo.endTimeFormatted) {
              finalEventEndTime = this.addHoursToTimeString(eventInfo.endTimeFormatted, 3);
            }
          } else if (source === 'google') {
            finalEventTime = eventInfo.startTimeFormatted || '00:00';
            finalEventEndTime = eventInfo.endTimeFormatted;
          } else if (source === 'microsoft') {
            finalEventTime = eventInfo.startTimeFormatted || '00:00';
            finalEventEndTime = eventInfo.endTimeFormatted;
          }

          if (existingExternalEvent) {
            // Compute diffs and update if needed (upsert behavior)
            const updateFields: any = {};
            const newEventDate = new Date(eventInfo.startDate);

            if (!existingExternalEvent.eventDate || existingExternalEvent.eventDate.toISOString().split('T')[0] !== eventInfo.startDate) {
              updateFields.eventDate = newEventDate;
            }
            if (existingExternalEvent.eventTime !== finalEventTime) {
              updateFields.eventTime = finalEventTime;
            }
            if ((existingExternalEvent as any).eventEndTime !== finalEventEndTime) {
              updateFields.eventEndTime = finalEventEndTime;
            }
            
            // Truncate event name if too long (max 200 characters)
            const maxNameLength = 200;
            let eventName = eventInfo.title || 'Untitled Event';
            if (eventName.length > maxNameLength) {
              eventName = eventName.substring(0, maxNameLength - 3) + '...';
              this.logger.warn(`⚠️ Event name truncated from ${eventInfo.title.length} to ${maxNameLength} characters`);
            }
            
            if (existingExternalEvent.eventName !== eventName) {
              updateFields.eventName = eventName;
            }
            const truncatedDescription = this.truncateDescription(eventInfo.description);
            if (existingExternalEvent.eventDescription !== truncatedDescription) {
              updateFields.eventDescription = truncatedDescription;
            }
            // Normalize isAllDay to boolean
            const incomingAllDay = !!(eventInfo.isAllDay || false);
            if ((existingExternalEvent as any).isAllDay !== incomingAllDay) {
              updateFields.isAllDay = incomingAllDay;
            }
            // If we ever pass status from providers, honor it. Otherwise keep 'active'.
            if (eventInfo.status && existingExternalEvent.eventStatus !== eventInfo.status) {
              updateFields.eventStatus = eventInfo.status;
            }

            if (Object.keys(updateFields).length > 0) {
              await this.eventModel.updateOne({ _id: existingExternalEvent._id }, { $set: updateFields }).exec();
              updatedCount++;
              this.logger.log(`♻️ Updated external event: ${eventInfo.title?.substring(0, 50)}${eventInfo.title?.length > 50 ? '...' : ''} on ${eventInfo.startDate} → ${finalEventTime} - ${finalEventEndTime || 'N/A'} (${source})`);
            } else {
              skippedCount++;
              this.logger.log(`⏭️ External event unchanged (skipped): ${eventInfo.title} on ${eventInfo.startDate} (${source})`);
            }
            continue;
          }

          // Also check if there's a booking event for the same date to avoid duplicates
          // Use a broader check since times might differ due to timezone adjustments
          const existingBookingEvent = await this.eventModel
            .findOne({
              userId: userId,
              eventType: 'booking',
              eventDate: new Date(eventInfo.startDate),
              eventStatus: 'active',
              // Check if the event names are similar (booking vs Orange sync)
              $or: [
                { eventName: { $regex: eventInfo.title?.replace('Réservation:', 'Booking:'), $options: 'i' } },
                { eventName: { $regex: eventInfo.title?.replace('Booking:', 'Réservation:'), $options: 'i' } }
              ]
            })
            .exec();

          if (existingBookingEvent) {
            // Link and update the booking event instead of creating a duplicate external event
            const bookingUpdate: any = {
              externalEventId: eventInfo.uid,
              externalCalendarSource: source
            };

            if (existingBookingEvent.eventTime !== finalEventTime) {
              bookingUpdate.eventTime = finalEventTime;
            }
            if ((existingBookingEvent as any).eventEndTime !== finalEventEndTime) {
              bookingUpdate.eventEndTime = finalEventEndTime;
            }
            // If date differs, update
            const incomingDateStr = new Date(eventInfo.startDate).toISOString().split('T')[0];
            const existingDateStr = existingBookingEvent.eventDate?.toISOString().split('T')[0];
            if (existingDateStr !== incomingDateStr) {
              bookingUpdate.eventDate = new Date(eventInfo.startDate);
            }

            if (Object.keys(bookingUpdate).length > 0) {
              await this.eventModel.updateOne({ _id: existingBookingEvent._id }, { $set: bookingUpdate }).exec();
              updatedCount++;
              this.logger.log(`🔗 Updated linked booking event with external ID: ${eventInfo.title} → ${finalEventTime} - ${finalEventEndTime || 'N/A'} (${source})`);
            } else {
              skippedCount++;
              this.logger.log(`⏭️ Booking event already up-to-date (skipped): ${eventInfo.title} on ${eventInfo.startDate}`);
            }
            continue;
          }

          // Debug logging for timezone issues
          this.logger.log(`🔍 Saving event from ${source}:`);
          this.logger.log(`   📅 Original startTime: ${eventInfo.startTime}`);
          this.logger.log(`   🕐 Formatted startTime: ${eventInfo.startTimeFormatted}`);
          this.logger.log(`   🌍 Timezone: ${eventInfo.timezone}`);
          this.logger.log(`   📍 StartTimeLocal: ${eventInfo.startTimeLocal}`);
          if (source === 'orange') {
            this.logger.log(`   🍊 Applied 3-hour Orange Calendar adjustment: ${eventInfo.startTimeFormatted} → ${finalEventTime}`);
          } else if (source === 'google') {
            this.logger.log(`   🔵 Using Google Calendar time as-is (already in Paris timezone): ${finalEventTime} - ${finalEventEndTime}`);
          } else if (source === 'microsoft') {
            this.logger.log(`   🟦 Using Microsoft Calendar time as-is (already in Paris timezone): ${finalEventTime} - ${finalEventEndTime}`);
          }

          // Truncate event name if too long (max 200 characters)
          const maxNameLength = 200;
          let eventName = eventInfo.title || 'Untitled Event';
          if (eventName.length > maxNameLength) {
            eventName = eventName.substring(0, maxNameLength - 3) + '...';
            this.logger.warn(`⚠️ Event name truncated from ${eventInfo.title.length} to ${maxNameLength} characters`);
          }

          // Create new event document
          const newEvent = new this.eventModel({
            userId: userId,
            eventName: eventName,
            eventDate: new Date(eventInfo.startDate),
            eventTime: finalEventTime,
            eventEndTime: finalEventEndTime, // Save the end time
            eventDescription: this.truncateDescription(eventInfo.description),
            eventType: 'external',
            externalCalendarSource: source,
            externalEventId: eventInfo.uid,
            eventStatus: 'active',
            isAllDay: eventInfo.isAllDay || false
          });

          await newEvent.save();
          savedCount++;

          this.logger.log(`✅ Saved event: ${eventInfo.title} on ${eventInfo.startDate} at ${finalEventTime} - ${finalEventEndTime || 'N/A'} (${source} calendar)`);

        } catch (saveError) {
          this.logger.error(`❌ Error saving event ${eventInfo.title}:`, saveError);
        }
      }

      this.logger.log(`📊 Save summary for ${source}: ${savedCount} new, ${updatedCount} updated, ${skippedCount} unchanged`);
      
      if (updatedCount > 0) {
        this.logger.log(`📈 Updated ${updatedCount} existing external event(s)`);
      }
      return savedCount + updatedCount;
    } catch (error) {
      this.logger.error('❌ Error in saveEventsToDatabase:', error);
      throw error;
    }
  }

  /**
   * Get or discover Orange calendar with caching and retry logic
   */
  /**
   * Discover the Orange CalDAV calendar URL using the RFC 4791 manual discovery flow.
   * Bypasses the `dav` library entirely (it sends PROPFIND to /users/{email}/ which now
   * returns 404 on Orange's SabreDAV backend).
   *
   * Flow:
   *  1. GET /.well-known/caldav  → follow redirect to get the real server root
   *  2. PROPFIND /               → parse <current-user-principal>
   *  3. PROPFIND {principal}/    → parse <calendar-home-set>
   *  4. PROPFIND {home}/  D:1   → find first cal:calendar collection
   */
  private async getOrangeCalendar(username: string, password: string): Promise<{ url: string; displayName: string; homeUrl: string }> {
    const cacheKey = `orange-${username}`;
    const cached = this.calendarCache.get(cacheKey);
    if (cached && (Date.now() - cached.timestamp) < this.CACHE_TTL) {
      this.logger.log('📅 Using cached calendar');
      return cached.calendar;
    }

    this.logger.log('🔍 Discovering Orange CalDAV calendar via RFC 4791 flow...');

    const authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    const baseHeaders = {
      'Authorization': authHeader,
      'Content-Type': 'text/xml; charset=utf-8',
      'User-Agent': 'Mozilla/5.0 (compatible) CalDAVSynchronizer/4.4',
    };

    const propfindBody = (props: string) =>
      `<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop>${props}</D:prop></D:propfind>`;

    // Extract href from INSIDE a named property tag (not just the first href in the doc)
    const extractPropHref = (xml: string, propLocalName: string): string | null => {
      const propRe = new RegExp(`<[^:>\\s]*:?${propLocalName}[^>]*>([\\s\\S]*?)<\\/[^:>\\s]*:?${propLocalName}>`, 'i');
      const propMatch = xml.match(propRe);
      if (!propMatch) return null;
      const hrefRe = /<[^:>\s]*:?href[^>]*>\s*([^\s<]+)\s*<\/[^:>\s]*:?href>/i;
      const hrefMatch = propMatch[1].match(hrefRe);
      return hrefMatch ? hrefMatch[1].trim() : null;
    };

    const extractTag = (xml: string, tag: string): string | null => {
      const re = new RegExp(`<[^:>\\s]*:?${tag}[^>]*>\\s*([^<]+)\\s*<\\/[^:>\\s]*:?${tag}>`, 'i');
      const m = xml.match(re);
      return m ? m[1].trim() : null;
    };

    // Encode special characters in URL path segments (e.g. @ → %40) while preserving slashes
    const encodePath = (path: string): string =>
      path.split('/').map(seg => seg ? encodeURIComponent(decodeURIComponent(seg)) : seg).join('/');

    const toAbsolute = (path: string, root: string): string => {
      const base = path.startsWith('http') ? path : `${root}${path.startsWith('/') ? '' : '/'}${path}`;
      // Encode the path portion only (preserve scheme + host)
      try {
        const u = new URL(base);
        u.pathname = encodePath(u.pathname);
        return u.toString();
      } catch { return base; }
    };

    // ── Step 1: Resolve the CalDAV server root via .well-known redirect ──────
    const wellKnownResp = await fetch('https://caldav.orange.fr/.well-known/caldav', {
      method: 'GET',
      redirect: 'follow',
      headers: { 'Authorization': authHeader, 'User-Agent': baseHeaders['User-Agent'] },
    });
    const serverRoot = 'https://caldav.orange.fr';
    this.logger.log(`📡 .well-known → ${serverRoot} (status ${wellKnownResp.status})`);

    // ── Step 2: PROPFIND / to get current-user-principal ────────────────────
    const rootPropfindResp = await fetch(`${serverRoot}/`, {
      method: 'PROPFIND',
      headers: { ...baseHeaders, 'Depth': '0' },
      body: propfindBody('<D:current-user-principal/>'),
    });
    this.logger.log(`📡 PROPFIND ${serverRoot}/ (Depth:0) → ${rootPropfindResp.status}`);
    const rootXml = await rootPropfindResp.text();

    // Extract href from inside <current-user-principal>, NOT the first href in the doc
    let principalPath = extractPropHref(rootXml, 'current-user-principal');
    if (!principalPath) {
      // Orange fallback: derive principal URL from username
      principalPath = `/principals/${encodeURIComponent(username)}/`;
      this.logger.log(`👤 current-user-principal not found, using fallback: ${principalPath}`);
    }
    const principalUrl = toAbsolute(principalPath, serverRoot);
    this.logger.log(`👤 Principal: ${principalUrl}`);

    // ── Step 3: PROPFIND {principal} to get calendar-home-set ───────────────
    const principalResp = await fetch(principalUrl, {
      method: 'PROPFIND',
      headers: { ...baseHeaders, 'Depth': '0' },
      body: propfindBody('<C:calendar-home-set/>'),
    });
    this.logger.log(`📡 PROPFIND ${principalUrl} (Depth:0) → ${principalResp.status}`);
    const principalXml = await principalResp.text();

    // Extract href from inside <calendar-home-set>
    let homePath = extractPropHref(principalXml, 'calendar-home-set');
    if (!homePath) {
      // Orange fallback: /calendars/{username}/
      homePath = `/calendars/${encodeURIComponent(username)}/`;
      this.logger.log(`🏠 calendar-home-set not found, using fallback: ${homePath}`);
    }
    const homeUrl = toAbsolute(homePath, serverRoot);
    this.logger.log(`🏠 Calendar home: ${homeUrl}`);

    // ── Step 4: PROPFIND {home} Depth:1 to list calendars ───────────────────
    const homeResp = await fetch(homeUrl, {
      method: 'PROPFIND',
      headers: { ...baseHeaders, 'Depth': '1' },
      body: propfindBody('<D:resourcetype/><D:displayname/>'),
    });
    this.logger.log(`📡 PROPFIND ${homeUrl} (Depth:1) → ${homeResp.status}`);
    const homeXml = await homeResp.text();
    this.logger.log(`📝 Home XML snippet: ${homeXml.substring(0, 1200)}`);

    // Parse <response> blocks and find the first one that contains <cal:calendar>
    const responseBlocks = homeXml.match(/<[^:>]*:?response[^>]*>[\s\S]*?<\/[^:>]*:?response>/gi) || [];
    this.logger.log(`📋 Found ${responseBlocks.length - 1} calendar(s): ${responseBlocks.slice(1).map(b => extractTag(b, 'href')).filter(Boolean).join(', ')}`);

    let calendarUrl: string | null = null;
    let displayName = 'Mon calendrier';
    for (const block of responseBlocks) {
      const blockHref = extractTag(block, 'href') || '';
      // Skip the home collection itself (exact match)
      const normalizedHome = homeUrl.replace(/^https?:\/\/[^/]+/, '');
      const normalizedBlock = blockHref.replace(/^https?:\/\/[^/]+/, '');
      if (normalizedBlock === normalizedHome || normalizedBlock === normalizedHome.replace(/\/$/, '')) continue;

      this.logger.log(`📦 Block href=${blockHref} | hasCalendar=${/<[^:>]*:?calendar\b[^>]*\/>/i.test(block)} | resourcetype snippet: ${block.match(/<[^:>]*:?resourcetype[^>]*>[\s\S]*?<\/[^:>]*:?resourcetype>/i)?.[0]?.substring(0, 120) ?? 'none'}`);

      // Match any self-closing tag whose local-name is exactly "calendar"
      // e.g. <cal:calendar/> or <C:calendar/> or <calendar/>
      if (!/<[^:>\s]*:?calendar\s*\/>/i.test(block)) continue;

      const href = blockHref;
      if (!href) continue;
      const name = extractTag(block, 'displayname');
      if (name) displayName = name;
      calendarUrl = href.startsWith('http') ? href : `${serverRoot}${href}`;
      break;
    }

    if (!calendarUrl) throw new Error('Orange CalDAV: no cal:calendar collection found in home set');

    this.logger.log(`📅 Calendar discovered: ${displayName} (${calendarUrl})`);

    // Ensure the calendar URL has properly encoded path segments (e.g. @ → %40)
    const encodedCalendarUrl = (() => {
      try {
        const u = new URL(calendarUrl);
        u.pathname = u.pathname.split('/').map(seg => seg ? encodeURIComponent(decodeURIComponent(seg)) : seg).join('/');
        return u.toString();
      } catch { return calendarUrl; }
    })();

    const result = { url: encodedCalendarUrl, displayName, homeUrl };
    this.calendarCache.set(cacheKey, { calendar: result, timestamp: Date.now() });
    return result;
  }

  /**
   * Convert UTC time to Paris timezone
   */
  private convertUtcToParisTime(year: string, month: string, day: string, hour: string, minute: string): { date: string; time: string } {
    try {
      // Create UTC date from the components
      const utcDate = new Date(`${year}-${month}-${day}T${hour}:${minute}:00Z`);

      // Convert to Paris timezone using Intl.DateTimeFormat for more reliable conversion
      const parisFormatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Europe/Paris',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      });

      const parts = parisFormatter.formatToParts(utcDate);
      const partsMap = parts.reduce((acc, part) => {
        acc[part.type] = part.value;
        return acc;
      }, {} as any);

      const result = {
        date: `${partsMap.year}-${partsMap.month}-${partsMap.day}`,
        time: `${partsMap.hour}:${partsMap.minute}`
      };

      return result;
    } catch (error) {
      this.logger.warn(`Error converting UTC to Paris time: ${error.message}`);
      // Fallback to original time if conversion needs
      return {
        date: `${year}-${month}-${day}`,
        time: `${hour}:${minute}`
      };
    }
  }

  /**
   * Check if event is all-day based on time information
   */
  private isAllDayEvent(event: any): boolean {
    // If no specific time is set, or if it's a date-only event, consider it all-day
    if (!event.startDate || !event.endDate) return false;

    const start = new Date(event.startDate);
    const end = new Date(event.endDate);

    // If start and end are on same day at 00:00, it's likely all-day
    return (
      start.getHours() === 0 &&
      start.getMinutes() === 0 &&
      end.getHours() === 0 &&
      end.getMinutes() === 0 &&
      start.toDateString() === end.toDateString()
    );
  }

  private addHoursToTimeString(timeStr: string, hoursToAdd: number): string {
    if (!timeStr || !timeStr.includes(':')) return '00:00';

    const [hours, minutes] = timeStr.split(':');
    const currentHour = parseInt(hours);
    const newHour = (currentHour + hoursToAdd) % 24;

    return `${newHour.toString().padStart(2, '0')}:${minutes}`;
  }

  /*
   @desc - run cron job to sync events every 1 hour
  */
  @Cron(CronExpression.EVERY_HOUR, { timeZone: 'Europe/Paris' })
  handleCron() {
    this.logger.log('🕒 Cron job triggered: Syncing calendar events...');
    this.syncEventsFromConnectors()
      .then(result => {
        this.logger.log(`🕒 Cron job completed: ${result.message}`);
      })
      .catch(error => {
        this.logger.error('❌ Cron job error during calendar sync:', error);
      });
  }
}
