/**
 * Enrichment routes — handles memory enrichment submission
 * and result polling endpoints.
 */
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticateRequest } from '../middleware/auth.js';
import { validateEnrichInput, validateResultsInput } from '../middleware/validation.js';
import { parseJsonResponse } from '../lib/sanitize.js';
import { fetchOgImages } from '../services/ogImage.js';
import {
  extractUrls,
  buildEnrichmentUserContent,
  buildEnrichmentSystemPrompt,
  buildUrlEnrichmentSystemPrompt,
  buildSmartEnrichmentPrompt,
  selectEnrichmentTools,
  classificationSchema,
  CLASSIFICATION_SYSTEM_PROMPT,
  URL_CLASSIFICATION_SYSTEM_PROMPT,
  sanitizeEnrichmentResult,
} from '../services/gemini.js';
import {
  shouldUseMapsGrounding,
  buildMapsToolConfig,
  extractMapsPlaces,
  applyMapsGrounding,
  applyPlacesGrounding,
  ungroundedPlaces,
  resolvePlacesWithMaps,
} from '../services/mapsGrounding.js';
import { sendSilentPush } from '../lib/silentPush.js';
import { createJobTracker, isStaleProcessing } from '../lib/enrichJobs.js';
import {
  buildEmbeddingText,
  buildEmbeddingContent,
  imagePartsFromContentParts,
  embedContents,
  EMBEDDING_MODEL,
} from '../lib/embedding.js';
import { buildAttachmentSearchData } from '../lib/attachmentText.js';

/**
 * Set sourceUrl on the enrichment result to the first user-provided URL.
 * This is used as the link CTA on the client instead of a generated search link.
 */
const attachSourceUrl = (sanitized, detectedUrls) => {
  if (detectedUrls.length > 0) {
    sanitized.sourceUrl = detectedUrls[0];
  }
};

/**
 * Await and attach OG preview images to a sanitized enrichment result.
 * Non-fatal — logs errors and continues without previews.
 */
const attachOgPreviews = async (ogImagePromise, sanitized, requestId) => {
  try {
    const ogImages = await ogImagePromise;
    if (ogImages.length > 0) {
      sanitized.linkPreviews = ogImages;
      console.log(`[Enrich] [${requestId}] Attached ${ogImages.length} OG preview image(s)`);
    }
  } catch (ogErr) {
    console.error(`[Enrich] [${requestId}] OG image fetch failed (non-fatal):`, ogErr.message);
  }
};

/**
 * Attach grounded Google Maps links to a sanitized result. Uses the places the
 * enrichment call grounded, then runs a Maps-only lookup for any place still
 * without a placeId. Non-fatal: a failed lookup leaves name + address search links.
 */
const groundLocations = async ({ ai, model, sanitized, groundedPlaces, detectedUrls, location, timeoutMs, requestId }) => {
  let places = groundedPlaces;
  applyMapsGrounding(sanitized, places, detectedUrls);
  applyPlacesGrounding(sanitized, places);

  const missing = ungroundedPlaces(sanitized);
  if (missing.length > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const extra = await resolvePlacesWithMaps(ai, model, missing, location, controller.signal);
      console.log(`[Enrich] [${requestId}] Maps lookup for ${missing.length} ungrounded place(s) returned ${extra.length} place(s)`);
      if (extra.length > 0) {
        places = [...places, ...extra];
        applyMapsGrounding(sanitized, places, detectedUrls);
        applyPlacesGrounding(sanitized, places);
      }
    } catch (err) {
      console.warn(`[Enrich] [${requestId}] Maps lookup failed (non-fatal):`, err.message);
    } finally {
      clearTimeout(timer);
    }
  }

  const all = sanitized.places ?? [];
  if (all.length > 0 || sanitized.locationContext) {
    console.log(`[Enrich] [${requestId}] Maps grounding: ${places.length} grounded place(s); main=${sanitized.locationContext?.placeId ? 'grounded' : 'search'}; places=${all.filter((p) => p.placeId).length}/${all.length} grounded`);
  }
};

// Cloud Run allows 10s after SIGTERM and the server exits at 9s. Running
// jobs get this long to finish before they are marked failed.
const SHUTDOWN_JOB_GRACE_MS = 6_000;

export const createEnrichRouter = ({ ai, db, MODEL_NAME, FALLBACK_MODEL_NAME, GEMINI_TIMEOUT_MS, ENRICHMENT_COLLECTION, ENRICHMENT_TTL_MS, ENRICHMENT_FAILED_TTL_MS, aiLimiter, shutdownHooks }) => {
  const router = Router();


  // requestId identifies the submission this result belongs to. A result is
  // not written over a newer submission's record (e.g. the user edited the
  // note while this job was still running).
  const persistEnrichmentResult = async (memoryId, userId, status, result, requestId) => {
    if (!db || !memoryId) return;

    const docRef = db.collection(ENRICHMENT_COLLECTION).doc(memoryId);

    try {
      // Verify ownership: only allow overwrite if doc doesn't exist or belongs to this user
      const existing = await docRef.get();
      if (existing.exists && existing.data().userId !== userId) {
        console.warn(`[Firestore] Ownership mismatch for enrichment ${memoryId}: requested by ${userId}, owned by ${existing.data().userId}`);
        return;
      }
      const currentRequestId = existing.exists ? existing.data().requestId : undefined;
      if (requestId && currentRequestId && currentRequestId !== requestId) {
        console.log(`[Firestore] Skipping stale ${status} result for ${memoryId}: a newer submission is in flight`);
        return;
      }

      const doc = {
        userId,
        status,
        createdAt: Date.now(),
        expireAt: new Date(Date.now() + (status === 'completed' ? ENRICHMENT_TTL_MS : ENRICHMENT_FAILED_TTL_MS)),
      };
      if (result) doc.result = result;
      if (requestId) doc.requestId = requestId;
      await docRef.set(doc);
    } catch (err) {
      console.error(`[Firestore] Failed to persist result for ${memoryId}:`, err.message);
    }
  };

  // Records that a queued job has begun running, so a long queue wait is not
  // mistaken for a job that died (see isStaleProcessing). Best-effort.
  const markJobStarted = async (memoryId, userId, requestId) => {
    if (!db || !memoryId) return;
    try {
      const docRef = db.collection(ENRICHMENT_COLLECTION).doc(memoryId);
      const existing = await docRef.get();
      if (!existing.exists) return;
      const data = existing.data();
      // Only this submission's own 'processing' record is touched.
      if (data.userId !== userId || data.status !== 'processing') return;
      if (requestId && data.requestId && data.requestId !== requestId) return;
      await docRef.update({ startedAt: Date.now() });
    } catch (err) {
      console.error(`[Firestore] Failed to mark ${memoryId} as started:`, err.message);
    }
  };

  // Jobs live only in this process's memory. When the instance is stopped,
  // the ones still queued or running are marked failed so the client can
  // retry them instead of waiting on a result that will never arrive.
  const jobTracker = createJobTracker((job, status, result) =>
    persistEnrichmentResult(job.memoryId, job.userId, status, result, job.requestId));
  if (Array.isArray(shutdownHooks)) {
    shutdownHooks.push(async () => {
      // Jobs about to finish get a few seconds to record their own result;
      // the rest of the shutdown window is kept for writing the failures.
      const failed = await jobTracker.drain(SHUTDOWN_JOB_GRACE_MS);
      if (failed > 0) console.warn(`[Enrich] Shut down with ${failed} unfinished job(s); marked them failed`);
    });
  }

  const enrichLimiter = rateLimit({
    windowMs: 60_000,
    max: 20,
    keyGenerator: (req) => req.userId || req.ip,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Try again later.' },
  });

  const resultsLimiter = rateLimit({
    windowMs: 60_000,
    max: 60,
    keyGenerator: (req) => req.userId || req.ip,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Rate limit exceeded. Try again later.' },
  });

  // --- POST /api/enrich ---
  router.post(
    '/',
    authenticateRequest,
    validateEnrichInput,
    enrichLimiter,
    async (req, res) => {
      const { text, attachments, location, tags, memoryId, requestId } = req.body;

      // Persist "processing" status
      if (db && memoryId) {
        try {
          const existingDoc = await db.collection(ENRICHMENT_COLLECTION).doc(memoryId).get();
          if (existingDoc.exists && existingDoc.data().userId !== req.userId) {
            console.warn(`[Enrich] [${req.requestId}] Ownership mismatch for memoryId=${memoryId}, user=${req.userId}`);
            return res.status(403).json({ error: 'Forbidden' });
          }
          await db.collection(ENRICHMENT_COLLECTION).doc(memoryId).set({
            userId: req.userId,
            status: 'processing',
            createdAt: Date.now(),
            expireAt: new Date(Date.now() + ENRICHMENT_TTL_MS),
            ...(requestId ? { requestId } : {}),
          });
        } catch (err) {
          console.error(`[Enrich] [${req.requestId}] Failed to persist processing status:`, err.message);
        }
      }

      // Acknowledge receipt immediately
      res.json({ status: 'accepted' });

      // settle() writes the job's final result, unless shutdown already marked it failed.
      const { settle, end } = jobTracker.begin({ memoryId, userId: req.userId, requestId });

      // --- Background enrichment processing (concurrency-limited) ---
      aiLimiter.run(async () => {
      const startTime = Date.now();
      await markJobStarted(memoryId, req.userId, requestId);
      const parts = [];
      // Each attachment paired with its Gemini part, for text extraction.
      const attachmentItems = [];
      const addAttachmentPart = (att, part) => {
        parts.push(part);
        attachmentItems.push({ id: att.id, name: att.name, part });
      };
      const uploadedFileNames = []; // Track Gemini File API uploads for cleanup

      const FILE_API_THRESHOLD = 1_200_000; // Use File API for attachments > 1.2MB base64 chars (matches client CHUNKED_UPLOAD_THRESHOLD)

      if (attachments && Array.isArray(attachments)) {
        for (const att of attachments) {
          // Case 1: Pre-uploaded via chunked upload — use fileUri directly
          if (att.fileUri) {
            addAttachmentPart(att, { fileData: { fileUri: att.fileUri, mimeType: att.mimeType } });
            if (att.geminiFileName) uploadedFileNames.push(att.geminiFileName);
            console.log(`[Enrich] [${req.requestId}] Using pre-uploaded file: ${att.fileUri}`);
            continue;
          }

          // Case 2: Inline data
          if (!att.data) continue;
          const base64Data = att.data.includes(',') ? att.data.split(',')[1] : att.data;
          if (!base64Data) continue;

          if (base64Data.length > FILE_API_THRESHOLD) {
            // Large inline attachment — upload via Gemini File API
            try {
              const buffer = Buffer.from(base64Data, 'base64');
              const blob = new Blob([buffer], { type: att.mimeType });
              const uploadResult = await ai.files.upload({
                file: blob,
                config: { mimeType: att.mimeType },
              });
              uploadedFileNames.push(uploadResult.name);
              addAttachmentPart(att, { fileData: { fileUri: uploadResult.uri, mimeType: att.mimeType } });
              console.log(`[Enrich] [${req.requestId}] Uploaded large attachment via File API: ${uploadResult.name} (${base64Data.length} base64 chars)`);
            } catch (uploadErr) {
              console.warn(`[Enrich] [${req.requestId}] File API upload failed, falling back to inlineData:`, uploadErr.message);
              addAttachmentPart(att, { inlineData: { data: base64Data, mimeType: att.mimeType } });
            }
          } else {
            // Small attachment — inline as before
            addAttachmentPart(att, { inlineData: { data: base64Data, mimeType: att.mimeType } });
          }
        }
      }

      // Transcribe the attachments and embed the text in chunks so search can
      // find words inside files. Runs alongside enrichment and never rejects;
      // a failure only means the note is searchable by its summary alone.
      const attachmentSearchPromise = buildAttachmentSearchData(ai, MODEL_NAME, attachmentItems, {
        log: (msg) => console.warn(`[Enrich] [${req.requestId}] ${msg} (non-fatal)`),
      });

      const detectedUrls = extractUrls(text);
      const hasUrls = detectedUrls.length > 0;

      // Start OG image fetch in parallel with classification (non-blocking)
      const ogImagePromise = hasUrls
        ? fetchOgImages(detectedUrls).catch(() => [])
        : Promise.resolve([]);

      const userContent = buildEnrichmentUserContent(text, tags);
      if (userContent) parts.push({ text: userContent });

      try {
        // --- Phase 1: Classification ---
        let classification = null;

        if (hasUrls) {
          try {
            console.log(`[Classify] [${req.requestId}] Starting URL classification...`);
            const classifyController = new AbortController();
            const classifyTimeout = setTimeout(() => classifyController.abort(), 25_000);
            const classifyResponse = await ai.models.generateContent({
              model: MODEL_NAME,
              contents: [{ role: 'user', parts }],
              config: {
                systemInstruction: URL_CLASSIFICATION_SYSTEM_PROMPT,
                tools: [{ urlContext: {} }, { googleSearch: {} }],
                responseMimeType: 'application/json',
                responseSchema: classificationSchema,
                thinkingConfig: { thinkingBudget: 0 },
                abortSignal: classifyController.signal,
              },
            });
            clearTimeout(classifyTimeout);
            classification = JSON.parse(classifyResponse.text || '{}');
            console.log(`[Classify] [${req.requestId}] URL type=${classification.contentType} search=${classification.searchRecommendation?.value} (${Date.now() - startTime}ms)`);
          } catch (classifyError) {
            console.error(`[Classify] [${req.requestId}] URL classification failed:`, classifyError.message);
          }
        } else {
          try {
            console.log(`[Classify] [${req.requestId}] Starting classification...`);
            const classifyController = new AbortController();
            const classifyTimeout = setTimeout(() => classifyController.abort(), 15_000);
            const classifyResponse = await ai.models.generateContent({
              model: MODEL_NAME,
              contents: [{ role: 'user', parts }],
              config: {
                systemInstruction: CLASSIFICATION_SYSTEM_PROMPT,
                responseMimeType: 'application/json',
                responseSchema: classificationSchema,
                thinkingConfig: { thinkingBudget: 0 },
                abortSignal: classifyController.signal,
              },
            });
            clearTimeout(classifyTimeout);
            classification = JSON.parse(classifyResponse.text || '{}');
            console.log(`[Classify] [${req.requestId}] type=${classification.contentType} search=${classification.searchRecommendation?.value} (${Date.now() - startTime}ms)`);
          } catch (classifyError) {
            console.error(`[Classify] [${req.requestId}] Classification failed:`, classifyError.message);
          }
        }

        // --- Phase 2: Enrichment ---
        let systemPrompt;
        let tools;

        if (classification) {
          systemPrompt = buildSmartEnrichmentPrompt(classification, tags, location, text, hasUrls ? detectedUrls : undefined);
          tools = selectEnrichmentTools(classification, hasUrls);
        } else if (hasUrls) {
          systemPrompt = buildUrlEnrichmentSystemPrompt(tags, location, detectedUrls);
          tools = [{ urlContext: {} }, { googleSearch: {} }];
        } else {
          systemPrompt = buildEnrichmentSystemPrompt(tags, location, text);
          tools = [{ googleSearch: {} }];
        }

        // Ground place lookups in Google Maps so the Maps link comes from a
        // real place result instead of a URL the model wrote itself.
        const useMaps = shouldUseMapsGrounding(classification, location);
        if (useMaps) tools = [...tools, { googleMaps: {} }];

        const enrichmentStrategy = hasUrls ? 'url'
          : (classification && classification.searchRecommendation?.value !== 'high' && classification.searchRecommendation?.value !== 'medium') ? 'summarize' : 'search';

        console.log(`[Enrich] [${req.requestId}] user=${req.userId} strategy=${enrichmentStrategy} text="${text?.substring(0, 50)}" urls=${detectedUrls.length} maps=${useMaps}`);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

        try {
          const config = { systemInstruction: systemPrompt, thinkingConfig: { thinkingBudget: 0 }, abortSignal: controller.signal };
          if (tools.length > 0) config.tools = tools;
          const mapsToolConfig = useMaps ? buildMapsToolConfig(location) : undefined;
          if (mapsToolConfig) config.toolConfig = mapsToolConfig;

          let response;
          try {
            response = await ai.models.generateContent({
              model: MODEL_NAME,
              contents: [{ role: 'user', parts }],
              config,
            });
          } catch (mapsError) {
            // If the model rejects the Maps tool (or this tool combination),
            // retry once without it rather than dropping to the fallback model.
            if (!useMaps || controller.signal.aborted) throw mapsError;
            console.warn(`[Enrich] [${req.requestId}] Call with Google Maps grounding failed, retrying without it:`, mapsError.message);
            config.tools = tools.filter((t) => !t.googleMaps);
            if (config.tools.length === 0) delete config.tools;
            delete config.toolConfig;
            response = await ai.models.generateContent({
              model: MODEL_NAME,
              contents: [{ role: 'user', parts }],
              config,
            });
          }
          clearTimeout(timeout);

          const responseText = response.text || '{}';
          console.log(`[Enrich] [${req.requestId}] Completed in ${Date.now() - startTime}ms. Response length: ${responseText.length}`);

          const parsed = parseJsonResponse(responseText);
          if (classification) parsed.contentType = classification.contentType;
          parsed.enrichmentStrategy = enrichmentStrategy;

          const sanitized = sanitizeEnrichmentResult(parsed);
          await groundLocations({
            ai, model: MODEL_NAME, sanitized, groundedPlaces: extractMapsPlaces(response),
            detectedUrls, location, timeoutMs: 20_000, requestId: req.requestId,
          });
          if (hasUrls) attachSourceUrl(sanitized, detectedUrls);

          // Attach OG preview images (awaiting the parallel fetch started earlier)
          await attachOgPreviews(ogImagePromise, sanitized, req.requestId);

          // Similarity embedding (non-fatal). Powers client-side "Related
          // Memories": the client stores this vector, syncs it with the memory,
          // and matches locally. A failure here just means the note has no
          // related-notes until the client backfills it via /api/embed.
          try {
            const embedInput = buildEmbeddingText(text, sanitized);
            if (embedInput) {
              const embedController = new AbortController();
              const embedTimeout = setTimeout(() => embedController.abort(), GEMINI_TIMEOUT_MS);
              try {
                // Multimodal: fold the note's images (already prepared as parts
                // for enrichment, and still valid — File API cleanup runs later)
                // into its vector so visually/semantically similar notes match,
                // not just text-similar ones. gemini-embedding-2 fuses the text
                // and image parts of this single Content into one vector.
                const imageParts = imagePartsFromContentParts(parts);
                const content = buildEmbeddingContent(embedInput, imageParts);
                const [vector] = await embedContents(ai, [content], { signal: embedController.signal });
                if (vector) {
                  sanitized.embedding = vector;
                  sanitized.embeddingModel = EMBEDDING_MODEL;
                }
              } finally {
                clearTimeout(embedTimeout);
              }
            }
          } catch (embedErr) {
            console.error(`[Enrich] [${req.requestId}] Embedding failed (non-fatal):`, embedErr.message);
          }

          Object.assign(sanitized, await attachmentSearchPromise);

          await settle('completed', sanitized);

          // Schedule a delayed silent push (30s grace period)
          // If the client polls and retrieves the result within 30s, the push is unnecessary
          // but the client handles duplicates gracefully
          setTimeout(async () => {
            try {
              await sendSilentPush(req.userId, {
                type: 'enrichment-complete',
                memoryId: memoryId || '',
              }, db);
            } catch (pushErr) {
              // Silent push is best-effort
              console.error('[Enrich] Silent push failed:', pushErr.message);
            }
          }, 30_000);
        } catch (primaryError) {
          clearTimeout(timeout);
          throw primaryError;
        }
      } catch (error) {
        const duration = Date.now() - startTime;
        console.error(`[Enrich] [${req.requestId}] Primary failed after ${duration}ms:`, error.message);

        // Fallback with stable model
        try {
          const fallbackController = new AbortController();
          const fallbackTimeout = setTimeout(() => fallbackController.abort(), GEMINI_TIMEOUT_MS);
          const fallbackSystemPrompt = hasUrls
            ? buildUrlEnrichmentSystemPrompt(tags, location, detectedUrls)
            : buildEnrichmentSystemPrompt(tags, location, text);
          const fallbackConfig = { systemInstruction: fallbackSystemPrompt, thinkingConfig: { thinkingBudget: 0 }, abortSignal: fallbackController.signal };
          if (hasUrls) fallbackConfig.tools = [{ urlContext: {} }, { googleSearch: {} }];

          const response = await ai.models.generateContent({
            model: FALLBACK_MODEL_NAME,
            contents: [{ role: 'user', parts }],
            config: fallbackConfig,
          });
          clearTimeout(fallbackTimeout);

          const parsed = parseJsonResponse(response.text || '{}');
          parsed.enrichmentStrategy = 'search';
          const sanitizedFallback = sanitizeEnrichmentResult(parsed);
          // The fallback runs without Maps grounding, so any mapsUri it wrote is
          // unverified; keep only a Maps link the user pasted.
          await groundLocations({
            ai, model: MODEL_NAME, sanitized: sanitizedFallback, groundedPlaces: [],
            detectedUrls, location, timeoutMs: 20_000, requestId: req.requestId,
          });
          if (hasUrls) attachSourceUrl(sanitizedFallback, detectedUrls);

          // Attach OG preview images (from the parallel fetch started earlier)
          await attachOgPreviews(ogImagePromise, sanitizedFallback, req.requestId);

          Object.assign(sanitizedFallback, await attachmentSearchPromise);

          await settle('completed', sanitizedFallback);

          // Schedule a delayed silent push (30s grace period)
          setTimeout(async () => {
            try {
              await sendSilentPush(req.userId, {
                type: 'enrichment-complete',
                memoryId: memoryId || '',
              }, db);
            } catch (pushErr) {
              console.error('[Enrich] Silent push failed:', pushErr.message);
            }
          }, 30_000);
        } catch (fallbackError) {
          console.error(`[Enrich] [${req.requestId}] Fallback also failed:`, fallbackError.message);
          await settle('failed', null);
        }
      } finally {
        // Clean up any files uploaded via Gemini File API (best-effort), once
        // the attachment transcription that reads them has settled.
        await attachmentSearchPromise;
        for (const name of uploadedFileNames) {
          ai.files.delete({ name }).catch(() => {});
        }
      }
      }).catch(async (err) => {
        // The job never ran (queue full) or threw outside its own handling.
        // Record the failure so the client stops waiting and offers a retry.
        console.error(`[Enrich] [${req.requestId}] Job did not complete:`, err.message);
        await settle('failed', null);
      }).finally(end);
    }
  );

  // --- POST /api/enrich/results ---
  router.post(
    '/results',
    authenticateRequest,
    validateResultsInput,
    resultsLimiter,
    async (req, res) => {
      const { memoryIds } = req.body;

      if (!db) return res.status(503).json({ error: 'Result recovery unavailable' });

      try {
        console.log(`[Results] [${req.requestId}] user=${req.userId} memoryIds=${memoryIds.length}`);
        const docRefs = memoryIds.map((id) => db.collection(ENRICHMENT_COLLECTION).doc(id));
        const snapshots = await db.getAll(...docRefs);

        const results = {};
        for (let i = 0; i < memoryIds.length; i++) {
          const snap = snapshots[i];
          if (!snap.exists) { results[memoryIds[i]] = { status: 'not_found' }; continue; }

          const data = snap.data();
          if (data.userId !== req.userId) { results[memoryIds[i]] = { status: 'not_found' }; continue; }

          if (data.status === 'completed' && data.result) {
            results[memoryIds[i]] = { status: 'completed', data: data.result, ...(data.requestId ? { requestId: data.requestId } : {}) };
          } else if (data.status === 'failed' || isStaleProcessing(data)) {
            results[memoryIds[i]] = { status: 'failed', ...(data.requestId ? { requestId: data.requestId } : {}) };
          } else {
            results[memoryIds[i]] = { status: data.status || 'unknown' };
          }
        }

        res.json({ results });
      } catch (error) {
        console.error(`[Results] [${req.requestId}] Failed:`, error.message);
        res.status(500).json({ error: 'Failed to fetch enrichment results' });
      }
    }
  );

  return router;
};
