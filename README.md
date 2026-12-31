# Lead Intelligence Pipeline

Multi-node agentic intake system for home service operators. Classifies inbound requests through four sequential AI nodes (intent, urgency, enrichment, routing) and outputs a structured lead card with CRM assignment and action decision.

**Live:** https://lead-pipeline-six.vercel.app

---

![Pipeline execution showing four sequential nodes with live state](screenshot-1.png)
![Operator lead card with CRM routing and human escalation](screenshot-2.png)

---

## Architecture

Four discrete Claude API calls, each with scoped context and typed output. Each node receives prior state, building signal progressively, mirroring a LangGraph `StateGraph` pipeline.

```
Intake Request
     │
     ▼
[Intent Classifier] → serviceCategory, issueType, confidence
     │
     ▼
[Urgency Engine]    → urgency, safetyRisk, timeline, flags
     │
     ▼
[Lead Enrichment]   → estimatedValue, intentStrength, jobSize
     │
     ▼
[Routing Agent]     → action, crmTarget, SLA, escalation
     │
     ▼
Operator Lead Card
```

---

## Stack

- Vanilla HTML/JS
- Anthropic Claude API (`claude-sonnet-5-5` by default, set with the `CLAUDE_MODEL` environment variable)
- Vercel serverless proxy

## Design decisions

- **Server-side steps.** The browser sends only the step name and the homeowner's text. Prompts, model and token limits live on the server, so the endpoint can't be used as an open Claude proxy.
- **Structured output.** Each node is instructed to return its result through a tool call with a JSON schema. If the model answers in text instead, the server accepts it only if it parses as JSON, and otherwise shows an error.
- **Human review.** If the classifier or router is less than 70% confident, the lead goes to a Human Review queue instead of being routed automatically. Urgent escalations keep their action and alert a person in parallel, so an emergency never waits for review.
- **Visible errors.** API failures (expired key, retired model, no credits) show a clear error instead of empty fields.
