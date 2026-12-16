/**
 * Screening Classification & Dedup
 *
 * Handles event classification (type, format, accessibility) and
 * duplicate detection for screenings. Extracted from the scraper
 * pipeline to keep insertScreening() focused on DB operations.
 */

import { db } from "@/db";
import { films, screenings as screeningsTable } from "@/db/schema";
import { eq, and, gte, lte, like, sql } from "drizzle-orm";
import {
  classifyEvent,
  likelyNeedsClassification,
} from "@/lib/event-classifier";
import type { EventType, ScreeningFormat } from "@/types/screening";
import type { RawScreening } from "../types";
import { listingEventNote, programmeStrandNote } from "./film-title-cleaner";

// ============================================================================
// Screening Metadata
// ============================================================================

/** Resolved screening metadata after classification. */
interface ScreeningMetadata {
  eventType: EventType | undefined;
  eventDescription: string | undefined;
  format: ScreeningFormat | undefined;
  isSpecialEvent: boolean;
  is3D: boolean;
  hasSubtitles: boolean;
  subtitleLanguage: string | null;
  hasAudioDescription: boolean;
  isRelaxedScreening: boolean;
  season: string | null;
}

/**
 * Classify a screening's event type, format, and accessibility.
 * Uses AI classification when the scraper didn't provide event data
 * and the title looks like it needs classification.
 */
export async function classifyScreening(
  screening: RawScreening
): Promise<ScreeningMetadata> {
  let eventType = screening.eventType as EventType | undefined;
  let eventDescription = screening.eventDescription;
  let format = screening.format as ScreeningFormat | undefined;
  let isSpecialEvent = false;
  let is3D = false;
  let hasSubtitles = false;
  let subtitleLanguage: string | null = null;
  let hasAudioDescription = false;
  // A scraper that names the type itself skips title classification below.
  let isRelaxedScreening = screening.eventType === "relaxed";
  let season: string | null = null;

  // If scraper didn't provide event data, try to classify the title
  const needsClassification =
    !screening.eventType &&
    !screening.format &&
    likelyNeedsClassification(screening.filmTitle);

  if (needsClassification) {
    try {
      const classification = await classifyEvent(screening.filmTitle);

      if (classification.eventTypes.length > 0 || classification.format) {
        console.log(
          `[Pipeline] Classified: "${screening.filmTitle}" → ${classification.eventTypes.join(", ") || classification.format || "accessibility"}`
        );
      }

      // Apply classification results
      isSpecialEvent = classification.isSpecialEvent;
      eventType = classification.eventTypes[0] || null;
      eventDescription =
        classification.eventTypes.length > 1
          ? `Also: ${classification.eventTypes.slice(1).join(", ")}`
          : classification.eventDescription ?? undefined;
      format = classification.format || format;
      is3D = classification.is3D;
      hasSubtitles = classification.hasSubtitles;
      subtitleLanguage = classification.subtitleLanguage;
      hasAudioDescription = classification.hasAudioDescription;
      isRelaxedScreening = classification.isRelaxedScreening;
      season = classification.season;
    } catch (error) {
      console.warn(`[Pipeline] Event classification failed:`, error);
      // Continue with scraper-provided data
    }
  } else if (likelyNeedsClassification(screening.filmTitle)) {
    // The scraper already named a format or event type, so the block above
    // does not run. Accessibility is still read off the title: BFI IMAX keeps
    // its screen format and a title like "Disclosure Day (with subtitles for
    // the D/deaf and those experiencing hearing loss)".
    try {
      const classification = await classifyEvent(screening.filmTitle);
      if (classification.hasSubtitles) {
        hasSubtitles = true;
        subtitleLanguage = classification.subtitleLanguage;
      }
      if (classification.hasAudioDescription) hasAudioDescription = true;
      if (classification.isRelaxedScreening) isRelaxedScreening = true;
      if (classification.is3D) is3D = true;
    } catch (error) {
      console.warn(`[Pipeline] Accessibility classification failed:`, error);
    }
  }

  // A preview or festival label peeled off the title is the screening note.
  // Applied when the scraper left the note empty, including when it already
  // named the event type (BFI sets "preview" and used to drop the label).
  // Castle appends " - Trans Awareness programme 2026" to the film instead;
  // that strand is the note when no label came first.
  if (!eventDescription) {
    const note =
      listingEventNote(screening.filmTitle) ||
      programmeStrandNote(screening.filmTitle);
    if (note) eventDescription = note;
  }

  return {
    eventType,
    eventDescription,
    format,
    isSpecialEvent,
    is3D,
    hasSubtitles,
    subtitleLanguage,
    hasAudioDescription,
    isRelaxedScreening,
    season,
  };
}

// ============================================================================
// Duplicate Detection
// ============================================================================

/** Result of a duplicate check. */
interface DuplicateCheckResult {
  /** The existing screening record, or null if no exact duplicate. */
  duplicate: typeof screeningsTable.$inferSelect | null;
  /** Whether this screening should be skipped (same time, different filmId but same normalized title). */
  shouldSkip: boolean;
  ticketRescheduled?: boolean;
}

/**
 * Check for duplicate screenings.
 *
 * Three-layer dedup:
 * 0. Same (cinemaId + sourceId + datetime) regardless of filmId. The cinema's
 *    source_id is the operational identity of a showing — if we've seen the
 *    same source_id at the same datetime before, it IS the same showing,
 *    even if a previous scrape resolved it to a different film. Returning
 *    the existing row lets the caller refresh its filmId to the current
 *    matcher's resolution.
 * 1. Exact composite key (filmId + cinemaId + datetime)
 * 2. Same (cinemaId + datetime) with a different filmId but same normalized title
 *    (catches duplicate film records creating duplicate screenings)
 */
export async function checkForDuplicate(
  filmId: string,
  cinemaId: string,
  datetime: Date,
  normalizeTitle: (title: string) => string,
  sourceId?: string,
  previousSourceId?: string,
  calendarUrl?: string
): Promise<DuplicateCheckResult> {
  // Layer 0: same (cinemaId, sourceId) regardless of filmId or datetime.
  //
  // Datetime is intentionally NOT in the WHERE clause — if it were, a re-scrape
  // with a corrected datetime (e.g. after a BST timezone-conversion regression
  // is fixed) would miss the existing row and insert a fresh one, leaving the
  // old (wrong-hour) row stranded. Without the datetime filter, the caller can
  // UPDATE the existing row's datetime in place. The companion unique index
  // `idx_screenings_cinema_source` enforces this invariant at the DB level.
  if (sourceId) {
    const [bySource] = await db
      .select()
      .from(screeningsTable)
      .where(
        and(
          eq(screeningsTable.cinemaId, cinemaId),
          eq(screeningsTable.sourceId, sourceId)
        )
      )
      .limit(1);

    if (bySource) {
      return { duplicate: bySource, shouldSkip: false };
    }
  }

  // Check for existing screening using exact composite key
  const [duplicate] = await db
    .select()
    .from(screeningsTable)
    .where(
      and(
        eq(screeningsTable.filmId, filmId),
        eq(screeningsTable.cinemaId, cinemaId),
        eq(screeningsTable.datetime, datetime)
      )
    )
    .limit(1);

  if (duplicate) {
    return { duplicate, shouldSkip: false };
  }

  // Close-Up announces a screening under a dated calendar key before
  // assigning its ticket ID. A corrected film match must update that same
  // showing even when TMDB spells its name differently.
  if (sourceId && previousSourceId && previousSourceId !== sourceId) {
    const [earlier] = await db.select().from(screeningsTable).where(and(
      eq(screeningsTable.cinemaId, cinemaId),
      eq(screeningsTable.datetime, datetime),
      eq(screeningsTable.sourceId, previousSourceId)
    )).limit(1);
    if (earlier) return { duplicate: earlier, shouldSkip: false };

    const sameDay = sql`(${screeningsTable.datetime} AT TIME ZONE 'Europe/London')::date =
            (${datetime.toISOString()}::timestamptz AT TIME ZONE 'Europe/London')::date`;
    const ticket = /^close-up-([0-9]+)-/.exec(sourceId);
    if (ticket && cinemaId === "close-up-cinema") {
      const previous = await db.select().from(screeningsTable).where(and(
        eq(screeningsTable.cinemaId, cinemaId),
        like(screeningsTable.sourceId, `close-up-${ticket[1]}-%`),
        sameDay
      )).limit(2);
      if (previous.length === 1) {
        return { duplicate: previous[0], shouldSkip: false, ticketRescheduled: true };
      }
    }

    // A reschedule or a title edit changes the calendar key. Only promote
    // an unambiguous search listing for the very same programme and day.
    if (calendarUrl && cinemaId === "close-up-cinema") {
      const rows = await db.select().from(screeningsTable).where(and(
        eq(screeningsTable.cinemaId, cinemaId),
        like(screeningsTable.sourceId, "close-up-search-%"),
        eq(screeningsTable.bookingUrl, calendarUrl),
        sameDay
      )).limit(2);
      if (rows.length === 1) return { duplicate: rows[0], shouldSkip: false };
    }
  }

  // Layer 1.5: Same filmId + cinemaId within ±2 minutes (catches sub-minute timestamp drift)
  const windowStart = new Date(datetime.getTime() - 120_000);
  const windowEnd = new Date(datetime.getTime() + 120_000);
  const [nearDuplicate] = await db
    .select()
    .from(screeningsTable)
    .where(
      and(
        eq(screeningsTable.filmId, filmId),
        eq(screeningsTable.cinemaId, cinemaId),
        gte(screeningsTable.datetime, windowStart),
        lte(screeningsTable.datetime, windowEnd)
      )
    )
    .limit(1);

  if (nearDuplicate) {
    return { duplicate: nearDuplicate, shouldSkip: false };
  }

  // Secondary dedup guard: check for same (cinemaId, ±2min window) with a different filmId
  // Widened from exact datetime to catch sub-minute timestamp drift across duplicate film records
  const [sameTimeDifferentFilm] = await db
    .select({ filmId: screeningsTable.filmId })
    .from(screeningsTable)
    .where(
      and(
        eq(screeningsTable.cinemaId, cinemaId),
        gte(screeningsTable.datetime, windowStart),
        lte(screeningsTable.datetime, windowEnd)
      )
    )
    .limit(1);

  if (sameTimeDifferentFilm && sameTimeDifferentFilm.filmId !== filmId) {
    // Look up both film titles and compare normalized versions
    const [existingFilm] = await db
      .select({ title: films.title })
      .from(films)
      .where(eq(films.id, sameTimeDifferentFilm.filmId))
      .limit(1);
    const [newFilm] = await db
      .select({ title: films.title })
      .from(films)
      .where(eq(films.id, filmId))
      .limit(1);

    if (existingFilm && newFilm) {
      const existingNorm = normalizeTitle(existingFilm.title);
      const newNorm = normalizeTitle(newFilm.title);
      if (existingNorm === newNorm) {
        console.warn(
          `[Pipeline] Skipping duplicate screening: "${newFilm.title}" at ${cinemaId} ${datetime.toISOString()} ` +
          `(already exists under different filmId with title "${existingFilm.title}")`
        );
        return { duplicate: null, shouldSkip: true };
      }
    }
  }

  return { duplicate: null, shouldSkip: false };
}
