# Tone Ranker — Scoring Rubric & Examples

This reference gives concrete anchors for the two core scores so the analysis
stays consistent across messages. Load it whenever you need to calibrate a
borderline score.

## Harshness scale (1–10)

| Score | Label | Typical signals |
|------|-------|-----------------|
| 1 | Exceptionally warm | Thanks, appreciation, collaborative ("really appreciate your help with…") |
| 2 | Friendly / soft | Polite, personable, low pressure |
| 3 | Polite & professional | Courteous; firm only where needed |
| 4 | Professional | Neutral-positive; appropriate assertiveness |
| 5 | Neutral / factual | No warmth, no hostility; pure information |
| 6 | Cool / detached | Curt but not rude; minimal courtesy |
| 7 | Blunt / abrasive | Short, clipped, dismissive tone; little courtesy |
| 8 | Sharp / hostile | Open criticism, frustration aimed at recipient |
| 9 | Accusatory / condescending | "You always…", blame, superiority, sarcasm |
| 10 | Threatening / abusive | Ultimatums, personal attacks, profanity, hostility |

**Dimensions to weigh:**
- *Blame framing* — "you" directed at a person vs. "the system/the ticket."
- *Absolutes & heat* — "never," "always," "unacceptable," ALL CAPS, multiple "!".
- *Passive aggression* — "as usual," "I guess," fake politeness.
- *Intensity vs. reality* — is the heat proportional to the actual urgency?
- *Courtesy markers* — presence/absence of please, thanks, acknowledging effort.

### Worked examples

- "Hi Sam, thanks for looking into this. The VPN drops every ~20 min since the
  update — any chance you can take a look when free?" → **2** (warm, low pressure).
- "The VPN is dropping. Please fix it." → **5** (neutral, factual, terse).
- "This VPN issue is unacceptable and you still haven't fixed it. I need this
  resolved NOW or I'm escalating." → **9** (accusatory, threatening, heat).

## Clarity scale (1–10)

| Score | Label | Typical signals |
|------|-------|-----------------|
| 1 | Incomprehensible | Missing what/who; vague complaint |
| 2 | Very unclear | Key details absent; recipient can't act |
| 3 | Confusing | Multiple issues mixed; request buried |
| 4 | Understandable w/ effort | Some gaps; needs a follow-up question |
| 5 | Adequate | Gets the point across but loose |
| 6 | Good | Clear enough; minor tightening possible |
| 7 | Clear | Specific, structured, actionable |
| 8 | Very clear | States what/when/impact + exact ask |
| 9 | Crystal clear | Complete context + prioritized ask |
| 10 | Textbook | Reproducible steps, impact, owner, deadline |

**Dimensions to weigh:**
- *Specificity* — concrete error, version, time, device, steps to reproduce.
- *Context completeness* — what happened, when, who's affected, business impact.
- *Structure* — single obvious ask vs. scattered across a wall of text.
- *Jargon balance* — precise enough for tech staff, not needlessly obscure.
- *Actionability* — does the recipient know exactly what to do next?

### Worked examples

- "Things are broken, please help." → **1** (no what, no context).
- "Email is slow sometimes. Can you check?" → **3** (vague; no when/scope).
- "Since 9am, 12 users in Marketing can't send external email (O365, error
  550). Internal mail works. Please advise ETA." → **9** (what/when/who/impact/ask).

## Reception prediction guidance

Map scores to likely reception:

- **Harsh ≥ 8** → high defensiveness; recipient may comply minimally or
  push back; relationship strain; possible slower goodwill.
- **Harsh 5–7 + Clarity high** → efficient but slightly cold; fine for repeat
  internal tickets, riskier with external/customer audiences.
- **Clarity ≤ 4** → recipient must ask clarifying questions; delays resolution;
  may read as low-effort or careless.
- **Warm (≤3) + Clear (≥7)** → fastest, most cooperative outcomes.

Always name the *mechanism* ("reads as a personal attack → they protect ego
rather than fix the bug") rather than just the label.
