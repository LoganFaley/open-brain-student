> **DRAFT, still being worked out.** "Ask my brain" is **built** (Dec 2026). The Dec 9 update
> below is the current direction; the decisions in its table are Logan's. Anything not in that
> table is an idea to discuss with Logan first, not a decision.

# Update, Dec 9 2026: Jarvis that goes and gets things done

## Why
The brain felt useless: to get anything out, Logan had to put everything in by hand, and it
only knew what he already knew. He wants an assistant that **goes out and gets knowledge**,
**does things** (research, create, automate, post), and runs departments like a company.

## The idea
- **Jarvis**: the one head bot Logan chats with, in an interface that feels like Claude/ChatGPT.
- **Departments** under Jarvis: social media, marketing, ideas, life, school. Each specialises,
  goes out and does work, and later runs its own helper bots.
- **Departments report up to Jarvis, not to each other.** Jarvis can answer
  "what's happening in social media?"
- **The brain becomes the company's shared memory, filled by the bots**, not by hand: chat
  answers worth keeping, research reports, department updates, all labeled with who made them.
- **Tools give bots abilities** (search the web, search the brain, save a report, message
  Telegram; later: edit video, post). Each new tool = a new skill.
- **Team screen** (Logan's reference screenshot: an org chart of agents with status badges):
  Jarvis at the top, departments below, helper bots under them; status (working / idle /
  **needs your approval**), latest report, cost this month, tools each bot may use.
- Long term: run real companies from it (content, video editing from Logan's clips,
  posting, websites, marketing), possibly testing several.

## Decisions (Dec 9 2026)
| Question | Decision |
|---|---|
| First department | **Social media** |
| Budget for bots working on their own | **About $5/month**, hard cap |
| Where bot reports arrive | **Telegram** (full report also saved in the brain) |
| Device | **Both** phone and computer |
| Niche | **Fitness + self-improvement** |
| Posting platform | **Instagram Reels** |
| Research schedule | **3 times a week** |
| Approvals | Bots draft; **Logan approves anything that goes out** |

## Build order (layers; each works on its own before the next)
0. **Safety first: done Dec 9 2026.** Spending caps, sign-ups off, `enrich-thought` and
   `weekly-digest` locked.
1. **Layer A: Jarvis chat.** Chat screen (first tab), conversation history, answers from the
   brain **and the web** (Anthropic web search tool, max 3 searches per answer), "Save to brain"
   button. Limits: 40 messages/day and the monthly cap.
2. **Layer B: Social media department.** `agents` table (one row per bot); "Viral Video Scout"
   finds fitness/self-improvement Shorts from the last 7 days via the YouTube Data API (Instagram
   and TikTok have no free official search), explains why they worked, suggests 3–5 Reels ideas,
   saves the report, sends a Telegram summary. Jarvis can talk about department reports.
3. **Layer C: Team screen.** Org chart on the computer, card list on the phone.
4. **Later:** more departments, helper bots, video assembly, auto-posting (needs an Instagram
   Business/Creator account and Meta's approval), websites.

---

# Original plan (Dec 2026, kept for reference)

# Jarvis: "the company of my life"

## Vision
A Jarvis-style AI assistant built on my Open Brain. For now it runs "the company of my life" (fitness, school, content, money). Later it grows into running a real business. It knows my life from what I've saved, so its help is personal, not generic.

## Structure
- Me: the CEO. I set direction and make the final calls.
- Jarvis (lead bot): the one assistant I talk to. It picks which specialist should handle a request and gives me one combined answer.
- Specialist bots. Life areas now: fitness coach, school/study bot, Instagram content bot, maybe a money bot. Business areas later: marketing, legal, ideas, implementation.
- Reporting back: every bot's work (plans, drafts, reports) is saved as a thought in my brain, labeled with which bot wrote it.

## One shared brain, different views
- Everything goes into ONE brain, labeled by bot. No separate silos.
- Each specialist searches only its own area, to stay focused.
- Jarvis searches everything: all thoughts, all bot reports, all bot feedback notes.
- Jarvis searches per question instead of loading everything, so it stays fast and cheap.
- Jarvis passes context down (e.g. tells the coach I have an exam this week).
- Jarvis writes a regular rollup, building on my weekly digest.

## How bots work
- Every bot is the same AI model through my call-llm gateway. Specialization comes from focus, not separate models.
- Each specialist is a PROFILE row in a table: name, emoji, job description, focus area, model choice. Adding a bot = adding a row, with no new code.
- Jarvis switches into the right profile and labels who's answering (e.g. "Coach:").
- The app gets an Agents screen showing each bot as a card I can tap to chat with directly.

## How a bot gets good
1. Job description: detailed instructions with examples.
2. Knowledge: brain search focused on its area, plus reference notes just for it.
3. Feedback memory: my corrections are saved as notes for that bot, and it reads them every time it answers.
4. Tools: search, save reports; later calendar and drafting posts.
5. Model choice: cheap model for quick check-ins, stronger one for planning.

## Rules for this feature
- Bots plan and draft; they don't act in the outside world. I approve anything that goes out.
- The legal bot is a helper, not a lawyer.
- Every bot response costs OpenRouter credit, so build in a usage limit.
- Start with 1 to 2 bots, not 10.
- All the security rules in CLAUDE.md apply (user_id filtering, no secrets in the browser, etc.).

## Build order
1. "Ask my brain" answers: I ask a question in my app's Search tab, it runs search_thoughts, reads the best matches, and writes a short answer that names which thoughts or videos it came from. Later also in Telegram. This is the foundation every bot will use.
2. Workout log and coach: the first specialist bot, with feedback memory.
3. Morning briefing on Telegram.
4. Bot profiles table, Agents screen, and Jarvis routing; then add the study bot and content bot.
Later: "connect the dots" pattern reports, weekly review and accountability, voice Jarvis.

## Still to decide
- The first real task I'd hand my "company."
- Exactly which bots I want and each one's job.
