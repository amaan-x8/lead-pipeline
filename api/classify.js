// Runs one step of the lead pipeline on the server.
// The browser only sends the step name, the homeowner's text and the prior state.
// Prompts, model and token limits live here, so the endpoint can't be used as an open Claude proxy.

const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MAX_TEXT = 1000;

const STEPS = {
  classify: {
    system:
      'You are the Intent Classification node in a home services intake pipeline. ' +
      'Identify the service category and issue type. serviceCategory examples: "HVAC Repair", "Plumbing", ' +
      '"Electrical", "Roofing", "Remodeling", "Solar". confidence is 0-100 and should be low when the request is vague or ambiguous.',
    schema: {
      type: 'object',
      properties: {
        serviceCategory: { type: 'string' },
        issueType: { type: 'string' },
        primaryKeywords: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'integer', minimum: 0, maximum: 100, description: 'Whole number from 0 to 100, for example 85' },
      },
      required: ['serviceCategory', 'issueType', 'primaryKeywords', 'confidence'],
    },
    context: (text) => `Homeowner request: "${text}"`,
  },
  assess: {
    system:
      'You are the Urgency Assessment node in a home services intake pipeline. Score urgency and detect safety signals. ' +
      'flags examples: "emergency", "safety risk", "elderly resident", "family with children", "seasonal", "price shopping", "potential upsell".',
    schema: {
      type: 'object',
      properties: {
        urgency: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] },
        urgencyScore: { type: 'number' },
        urgencyReason: { type: 'string' },
        timeline: { type: 'string', enum: ['Today', 'This Week', 'This Month', 'Flexible', 'Exploring'] },
        safetyRisk: { type: 'boolean' },
        safetyDetail: { type: ['string', 'null'] },
        flags: { type: 'array', items: { type: 'string' } },
      },
      required: ['urgency', 'urgencyScore', 'urgencyReason', 'timeline', 'safetyRisk', 'flags'],
    },
    context: (text, s) => `Homeowner request: "${text}"\n\nClassification: ${JSON.stringify(s.classify)}`,
  },
  enrich: {
    system:
      'You are the Lead Enrichment node in a home services intake pipeline. Estimate job size and value and extract context. ' +
      'estimatedValue is a dollar range such as "$150-$400". intentStrength is 1-10.',
    schema: {
      type: 'object',
      properties: {
        estimatedJobSize: { type: 'string', enum: ['SMALL', 'MEDIUM', 'LARGE', 'ENTERPRISE'] },
        estimatedValue: { type: 'string' },
        revenueSignal: { type: 'number' },
        intentStrength: { type: 'number' },
        membershipUpsellLikely: { type: 'boolean' },
        extractedDetails: {
          type: 'object',
          properties: {
            location: { type: ['string', 'null'] },
            timeConstraint: { type: ['string', 'null'] },
            affectedPersons: { type: ['string', 'null'] },
          },
        },
      },
      required: ['estimatedJobSize', 'estimatedValue', 'intentStrength', 'membershipUpsellLikely'],
    },
    context: (text, s) =>
      `Homeowner request: "${text}"\n\nClassification: ${JSON.stringify(s.classify)}\n\nUrgency: ${JSON.stringify(s.assess)}`,
  },
  route: {
    system:
      'You are the Routing Agent node in a home services intake pipeline. Choose the action, queue and CRM target. ' +
      'assignedQueue examples: "Emergency Dispatch", "Standard Booking", "Inside Sales", "Nurture Sequence". ' +
      'Set escalateToHuman to true when there is a safety risk you cannot triage, or when the request is too ambiguous to route confidently.',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['BOOK NOW', 'CALL BACK', 'ROUTE TO SALES', 'FOLLOW UP'] },
        actionReason: { type: 'string' },
        assignedQueue: { type: 'string' },
        crmTarget: { type: 'string', enum: ['ServiceTitan', 'Salesforce', 'i360', 'LeadPerfection'] },
        escalateToHuman: { type: 'boolean' },
        escalationReason: { type: ['string', 'null'] },
        nextStep: { type: 'string' },
        slaHours: { type: 'number' },
        confidenceScore: { type: 'integer', minimum: 0, maximum: 100, description: 'Whole number from 0 to 100, for example 85' },
      },
      required: ['action', 'actionReason', 'assignedQueue', 'crmTarget', 'escalateToHuman', 'nextStep', 'slaHours', 'confidenceScore'],
    },
    context: (text, s) => `Homeowner request: "${text}"\n\nPipeline state:\n${JSON.stringify(s, null, 2)}`,
  },
};

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  if (!sameOrigin(req)) return res.status(403).json({ error: 'Requests are only accepted from this site' });

  const { step, text, state = {} } = req.body || {};
  const def = STEPS[step];
  if (!def) return res.status(400).json({ error: `Unknown step: ${step}` });
  if (typeof text !== 'string' || !text.trim()) return res.status(400).json({ error: 'Request text is empty' });
  if (text.length > MAX_TEXT) return res.status(400).json({ error: `Request text is over ${MAX_TEXT} characters` });
  if (!process.env.ANTHROPIC_KEY) return res.status(500).json({ error: 'Server is missing ANTHROPIC_KEY' });

  const tool = { name: `${step}_result`, description: `Structured output of the ${step} node`, input_schema: def.schema };

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1000,
        system: `${def.system}\n\nAlways respond by calling the ${tool.name} tool. Do not reply in plain text.`,
        tools: [tool],
        tool_choice: { type: 'auto' },
        messages: [{ role: 'user', content: def.context(text.trim(), state) }],
      }),
    });

    const data = await response.json();
    if (!response.ok) {
      const message = data?.error?.message || `Claude API returned ${response.status}`;
      return res.status(502).json({ error: `${data?.error?.type || 'api_error'}: ${message}` });
    }

    const block = (data.content || []).find((b) => b.type === 'tool_use');
    if (block) return res.status(200).json({ result: block.input, model: MODEL });

    // Fallback: if the model answered in text, accept it only if it is valid JSON.
    const textBlock = (data.content || []).find((b) => b.type === 'text');
    if (textBlock) {
      try {
        const parsed = JSON.parse(textBlock.text.replace(/```json|```/g, '').trim());
        return res.status(200).json({ result: parsed, model: MODEL });
      } catch {}
    }
    return res.status(502).json({ error: 'Claude did not return structured output for this step' });
  } catch (err) {
    return res.status(500).json({ error: `Server error: ${err.message}` });
  }
}
