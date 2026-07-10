const fetch = require("node-fetch");
const { getWordData } = require("./wordPacks");

// ── Scripted fallback ─────────────────────────────────────────────────────────
function getScriptedClue(word, isImposter = false, usedClues = []) {
  const data = getWordData(word);
  if (!data) return null;

  const pool = isImposter ? data.blendClues : data.ownClues;
  const available = pool.filter(c => !usedClues.includes(c));
  const source = available.length > 0 ? available : pool;
  return source[Math.floor(Math.random() * source.length)];
}

// ── AI bot with full game context ─────────────────────────────────────────────
async function getAIClue({ word, isImposter, crewWord, imposterWord, category, position, totalPlayers, cluesSoFar }) {
  try {
    // Build what the bot knows about clues so far
    const clueContext = cluesSoFar.length > 0
      ? `Clues given so far by other players:\n${cluesSoFar.map((c, i) => `  Player ${i + 1}: "${c.clue}"`).join('\n')}`
      : 'You are the first player to give a clue.';

    const positionContext = position <= 2
      ? 'You are going early — be somewhat vague since there is little context yet.'
      : position >= totalPlayers - 1
      ? 'You are going last — you can see all other clues, use them to calibrate your response.'
      : 'You are in the middle — balance between proving knowledge and not being too obvious.';

    const rolePrompt = isImposter
      ? `YOUR ROLE: You are the IMPOSTER. Your secret word is "${word}".
The majority of players have the word "${crewWord}". You must pretend you also have "${crewWord}".
Study the clues already given — they likely reflect "${crewWord}". Your clue must fit naturally with them.
Pick something ambiguous that could apply to both "${word}" and "${crewWord}".
Do NOT give a clue that is too specific to "${word}" — that will expose you.
Do NOT repeat a clue already used.`
      : `YOUR ROLE: You are CREW. Your secret word is "${word}".
Give a clue that clearly proves you know "${word}" without saying it directly.
Be specific enough to prove knowledge but not so obvious it hands the answer to imposters.
Do NOT repeat a clue already used.`;

    const prompt = `You are playing a social deduction word game called Imposter.
Category: ${category}
Total players: ${totalPlayers}
Your position in turn order: ${position} of ${totalPlayers}

${rolePrompt}

${clueContext}

${positionContext}

Rules:
- Respond with ONLY a single lowercase word
- Do not use the word "${word}" or "${crewWord}" as your clue
- Do not use "${imposterWord}" as your clue
- One word only, no punctuation

Your clue:`;

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "claude-sonnet-4-20250514",
        max_tokens: 10,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    const data = await response.json();
    const clue = data?.content?.[0]?.text?.trim().toLowerCase().replace(/[^a-z]/g, "");

    const usedWords = cluesSoFar.map(c => c.clue);
    const forbidden = [word.toLowerCase(), crewWord.toLowerCase(), imposterWord.toLowerCase()];

    if (clue && clue.length > 1 && !forbidden.includes(clue) && !usedWords.includes(clue)) {
      return clue;
    }
    throw new Error("Invalid AI clue");
  } catch (err) {
    console.warn(`AI clue failed for "${word}": ${err.message}`);
    return null;
  }
}

// ── Main entry point ──────────────────────────────────────────────────────────
async function getBotClue({ word, isImposter, crewWord, imposterWord, category, position, totalPlayers, cluesSoFar }) {
  const usedClues = cluesSoFar.map(c => c.clue);

  // Try AI first
  const aiClue = await getAIClue({ word, isImposter, crewWord, imposterWord, category, position, totalPlayers, cluesSoFar });
  if (aiClue) return aiClue;

  // Fall back to scripted
  const scripted = getScriptedClue(word, isImposter, usedClues);
  if (scripted) return scripted;

  // Last resort generic fallback
  const generic = isImposter
    ? ["similar", "related", "common", "shared", "connected", "linked", "both", "either"]
    : ["notable", "known", "classic", "typical", "standard", "usual", "distinct", "clear"];
  return generic[Math.floor(Math.random() * generic.length)];
}

// ── Bot names ─────────────────────────────────────────────────────────────────
const botNames = [
  "Alex", "Jordan", "Sam", "Taylor", "Morgan", "Riley", "Casey", "Drew",
  "Quinn", "Blake", "Avery", "Peyton", "Reese", "Skyler", "Jamie",
  "Charlie", "Robin", "Sage", "River", "Phoenix",
];

function getRandomBotName(usedNames = []) {
  const available = botNames.filter(n => !usedNames.includes(n));
  const pool = available.length > 0 ? available : botNames;
  return pool[Math.floor(Math.random() * pool.length)];
}

module.exports = { getBotClue, getRandomBotName };
