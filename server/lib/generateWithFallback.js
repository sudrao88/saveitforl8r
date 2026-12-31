/**
 * Runs a Gemini generateContent call on the primary model and, if that fails
 * or times out, once more on the fallback model. Both attempts share one
 * deadline, so the caller gets an answer or an error inside `deadlineMs`.
 *
 * The timeout is passed as `config.abortSignal`, which is the only place the
 * SDK reads one from.
 */

const callWithTimeout = async (ai, model, request, timeoutMs) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await ai.models.generateContent({
      ...request,
      model,
      config: { ...request.config, abortSignal: controller.signal },
    });
  } finally {
    clearTimeout(timer);
  }
};

/**
 * @param {object} ai - GoogleGenAI client
 * @param {object} options
 * @param {string} options.primaryModel
 * @param {string} options.fallbackModel
 * @param {object} options.request - `{ contents, config }` for generateContent
 * @param {number} options.deadlineMs - total time for both attempts
 * @param {number} options.primaryTimeoutMs - time for the primary attempt
 * @param {number} options.minFallbackMs - skip the fallback if less time than this is left
 * @param {(error: Error) => void} [options.onPrimaryError]
 * @returns {Promise<{ response: object, usedFallback: boolean }>}
 */
export const generateWithFallback = async (ai, {
  primaryModel, fallbackModel, request, deadlineMs, primaryTimeoutMs, minFallbackMs, onPrimaryError,
}) => {
  const deadline = Date.now() + deadlineMs;
  try {
    const response = await callWithTimeout(ai, primaryModel, request, Math.min(primaryTimeoutMs, deadlineMs));
    return { response, usedFallback: false };
  } catch (primaryError) {
    const remainingMs = deadline - Date.now();
    if (remainingMs < minFallbackMs) throw primaryError;
    onPrimaryError?.(primaryError);
    const response = await callWithTimeout(ai, fallbackModel, request, remainingMs);
    return { response, usedFallback: true };
  }
};
