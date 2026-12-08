> **DRAFT, still being worked out.** Only build order step 1 ("Ask my brain") is decided,
> and it is **built** (Dec 2026: the Ask button in the app's Search tab, `ask-brain` function).
> Everything else is an idea to discuss with Logan, not a decision. Don't build any of it
> without talking it through first.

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
