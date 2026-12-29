import { ThemeInput, ThemeType } from '@ai-insights/types';

// The discovery questions for each theme type: what a seller needs to uncover
// about the account. Every theme report answers these as its first themes.
export const DISCOVERY_PARAMS: Record<ThemeType, { parameter: string; question: string }[]> = {
  business: [
    { parameter: 'Strategic Imperatives', question: 'Is the customer focusing on cutting costs or launching new digital products?' },
    { parameter: 'Industry Vertical', question: 'What specific industry regulations (e.g., DORA in EU banking) are keeping them up at night?' },
    { parameter: 'Geographic Footprint', question: 'Are they expanding into new regions with strict data residency laws?' },
  ],
  technology: [
    { parameter: 'Infrastructure Topology', question: 'Are they trapped in legacy on-prem data centers, or are they cloud-native?' },
    { parameter: 'Integration Ecosystem', question: 'What are their non-negotiable core systems (e.g., SAP, Salesforce)?' },
    { parameter: 'Developer Experience', question: 'Is their internal IT team highly skilled or struggling with a skills gap?' },
  ],
  sustainability: [
    { parameter: 'Carbon Footprint Tracking', question: 'Do they have public net-zero targets (e.g., by 2030 or 2040)?' },
    { parameter: 'Regulatory Reporting', question: 'Are they subject to strict upcoming ESG disclosures (like CSRD)?' },
  ],
};

export function hasSeller(input: ThemeInput): boolean {
  return Boolean(input.userOrganization || input.solutionPortfolio);
}

/**
 * The optional inputs, written as instructions. Goes into BOTH the web
 * research query and the synthesis prompt, so an input the user gave actually
 * changes what is searched for, not only how the answer is worded. Empty when
 * no optional input was given.
 */
export function themeContextBlock(input: ThemeInput): string {
  const t = input.companyName;
  const lines: string[] = [];
  if (input.industry) {
    lines.push(`INDUSTRY: ${t} operates in ${input.industry}. Look specifically for regulations, market shifts and competitive moves in ${input.industry} that affect ${t}.`);
  }
  if (input.keyTriggers) {
    lines.push(`KEY TRIGGERS (top priority): Search first and hardest for evidence of these trigger events at ${t}, with dates, and for the initiatives and investments they relate to: ${input.keyTriggers}.`);
  }
  if (input.focusTechnologies) {
    lines.push(`FOCUS TECHNOLOGIES (top priority): Search first and hardest for ${t}'s investments, projects and initiatives in: ${input.focusTechnologies}. Report named vendors, amounts, dates, status and plans for each before covering any other technology.`);
  }
  if (hasSeller(input)) {
    const seller = input.userOrganization ? `${input.userOrganization}${input.userDomain ? ` (${input.userDomain})` : ''}` : 'the seller';
    lines.push(`SELLER CONTEXT: This research supports ${seller}${input.solutionPortfolio ? `, which offers: ${input.solutionPortfolio}` : ''}. Surface evidence at ${t} of needs, pain points, current vendors and initiatives relevant to these offerings.`);
  }
  return lines.join('\n');
}

export function discoveryQuestionsBlock(input: ThemeInput): string {
  return DISCOVERY_PARAMS[input.themeType]
    .map((p, i) => `${i + 1}. ${p.parameter}: ${p.question.replace(/\bthey\b|\bthe customer\b/gi, input.companyName)}`)
    .join('\n');
}

/** Technology and Business Themes: the past 24 months, plus anything announced for the years ahead. */
export function techWindowInstruction(now = new Date()): string {
  const fmt = (d: Date) => d.toLocaleDateString('en-US', { year: 'numeric', month: 'long' });
  const start = new Date(now); start.setMonth(start.getMonth() - 24);
  return `TIME WINDOW: Today is ${fmt(now)}. Use only investments announced, started or reported from ${fmt(start)} onward, plus plans and expected investments for the coming years. Use older material only for a programme that is still running, and say so.\n\n`;
}

// A technology or business theme is an investment or initiative. Bullets about what the company has not
// disclosed, or about the sources themselves, are not.
const ABSENCE = /\b(?:does|did|has|have) not (?:yet )?(?:publicly )?(?:disclose|name|communicate|announce|report)|\bno (?:publicly )?(?:disclosed|named)\b|\babsence of\b|\bnot (?:been )?publicly disclosed\b|\bavailable (?:primary )?sources\b/i;

export function dropAbsenceClaims(text: string | undefined): string {
  if (!text) return text ?? '';
  const isBullets = text.includes('•');
  const parts = isBullets ? text.split(/\n?•\s*/) : text.split(/(?<=[.!?])\s+(?=[A-Z])/);
  const kept = parts.map((p) => p.trim()).filter(Boolean)
    .map((p) => p.split(/(?<=[.!?])\s+(?=[A-Z])/).filter((x) => !ABSENCE.test(x)).join(' ')).filter(Boolean);
  return isBullets ? kept.map((p) => `• ${p}`).join('\n') : kept.join(' ');
}
