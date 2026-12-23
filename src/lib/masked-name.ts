/** 林○美: the first and the last character with one ○, so it doesn't tell the length; of two characters only the first
 * (PLT-60-AC14f). `app.mgt207_masked_name` writes the same form for messages. Only call it on the server. */
export function maskedName(name: string | null | undefined) {
  const letters = [...String(name ?? "").replace(/〔範例資料〕|（範例資料）|\[Sample data\]/g, "").trim()];
  if (letters.length < 2) return "○";
  return letters.length === 2 ? `${letters[0]}○` : `${letters[0]}○${letters.at(-1)}`;
}
