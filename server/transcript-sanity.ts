// ASR transcripts are evidence, not truth. Whisper hallucinates phrase loops on music, ambience
// and servo noise (the ROCm transformers path ignores the node's VAD option), so a transcript that
// repeats one phrase hundreds of times must never become dialogue. This filter is harness-agnostic:
// it runs on Riverfield's Whisper output and on a harness-supplied transcript alike.

export type TranscriptVerdict = {
  usable: boolean;
  reason?: string;
  words: number;
  uniqueRatio: number;
  repeatedPhrase?: string;
};

const WORDS = (text: string) => (String(text ?? "").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) ?? []);

/** Detect the classic Whisper degeneration loop: one short phrase repeated for the whole clip. */
export function assessTranscript(text: string, durationSeconds = 0): TranscriptVerdict {
  const words = WORDS(text);
  const count = words.length;
  const unique = new Set(words).size;
  const uniqueRatio = count ? unique / count : 1;
  if (count < 6) return { usable: true, words: count, uniqueRatio };
  if (count >= 12 && uniqueRatio < 0.22)
    return { usable: false, reason: `repetition loop: ${unique} distinct words in ${count}`, words: count, uniqueRatio };
  // A phrase of 4+ words repeated at least three times and covering most of the clip.
  for (const size of [6, 5, 4]) {
    const seen = new Map<string, number>();
    let best = { phrase: "", hits: 0 };
    for (let index = 0; index + size <= words.length; index += 1) {
      const phrase = words.slice(index, index + size).join(" ");
      const hits = (seen.get(phrase) ?? 0) + 1;
      seen.set(phrase, hits);
      if (hits > best.hits) best = { phrase, hits };
    }
    if (best.hits >= 3 && (best.hits * size) / count >= 0.42)
      return { usable: false, reason: `repeated phrase "${best.phrase}" x${best.hits}`, words: count, uniqueRatio, repeatedPhrase: best.phrase };
  }
  // Speech cannot plausibly run at more than ~8 words per second; a short ambience clip that does
  // is a hallucination, not dialogue.
  if (durationSeconds > 0 && count / durationSeconds > 8)
    return { usable: false, reason: `${count} words in ${durationSeconds.toFixed(1)} s`, words: count, uniqueRatio };
  if (durationSeconds > 0 && durationSeconds < 1 && count > 30)
    return { usable: false, reason: `${count} words in ${durationSeconds.toFixed(1)} s`, words: count, uniqueRatio };
  return { usable: true, words: count, uniqueRatio };
}
