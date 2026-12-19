// Make model text safe for text-to-speech. Models sometimes emit markdown, symbols or emoji
// despite the prompt; read aloud those sound like noise or get spelled out.

export function cleanForSpeech(text) {
  return String(text)
    .replace(/°\s*C\b/g, ' degrees Celsius')
    .replace(/°/g, ' degrees')
    .replace(/(\d)\s*%/g, '$1 percent')
    .replace(/%/g, ' percent')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/[*_`#>~|]+/g, '')
    .replace(/[ \t]{2,}/g, ' ');
}
