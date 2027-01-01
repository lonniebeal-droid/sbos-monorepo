import { Injectable } from '@nestjs/common';

import type {
  ChatProvider,
  ChatRequest,
  ChatResult,
  KnowledgeSnippet,
} from './chat-provider.interface';

/**
 * Offline, deterministic Jessie chat provider. It produces genuinely useful,
 * on-role replies from the latest user message, the assistant kind, and any
 * grounding knowledge — with no external API dependency. A hosted LLM provider
 * implements the same interface for production-grade generation.
 */
@Injectable()
export class HeuristicChatProvider implements ChatProvider {
  readonly provider = 'heuristic-chat-v1';

  async generateReply(request: ChatRequest): Promise<ChatResult> {
    const lastUser = [...request.messages]
      .reverse()
      .find((m) => m.role === 'user');
    const message = (lastUser?.content ?? '').trim();
    const grounding = this.matchKnowledge(message, request.knowledge);

    let content: string;
    switch (request.kind) {
      case 'RECEPTIONIST':
        content = this.receptionist(message, grounding);
        break;
      case 'SCHEDULING':
        content = this.scheduling(message);
        break;
      case 'INTAKE':
        content = this.intake(request.messages.filter((m) => m.role === 'user').length);
        break;
      case 'CLINICAL':
        content = this.clinical(message);
        break;
      case 'KNOWLEDGE':
        content = this.knowledge(message, grounding);
        break;
      case 'GENERAL':
      default:
        content = this.general(message, grounding);
        break;
    }

    return { content, provider: this.provider };
  }

  private matchKnowledge(
    message: string,
    knowledge?: KnowledgeSnippet[],
  ): KnowledgeSnippet | undefined {
    if (!knowledge || knowledge.length === 0 || !message) return undefined;
    const terms = message.toLowerCase().split(/\W+/).filter((t) => t.length > 3);
    let best: { snippet: KnowledgeSnippet; score: number } | undefined;
    for (const snippet of knowledge) {
      const haystack = `${snippet.title} ${snippet.body}`.toLowerCase();
      const score = terms.reduce(
        (sum, term) => sum + (haystack.includes(term) ? 1 : 0),
        0,
      );
      if (score > 0 && (!best || score > best.score)) {
        best = { snippet, score };
      }
    }
    return best?.snippet;
  }

  private summarize(body: string): string {
    const firstSentence = body.split(/(?<=[.!?])\s/)[0];
    return firstSentence.length > 280
      ? `${firstSentence.slice(0, 277)}…`
      : firstSentence;
  }

  private receptionist(message: string, grounding?: KnowledgeSnippet): string {
    if (!message) {
      return "Hi, I'm Jessie. How can I help you today — scheduling an appointment, a question about our services, or getting started as a new client?";
    }
    if (/\b(please hold|one moment|hang on|hold on|give me (?:a second|a moment)|(?:please|can you) wait)\b/i.test(message)) {
      return 'Of course; take your time. I’m here when you are ready.';
    }
    if (/\b(?:are you|is this) (?:an? )?(?:ai|bot|robot|virtual assistant|human|real person)\b|\bwhat are you\b/i.test(message)) {
      return 'I’m Jessie, an automated receptionist assistant. I can help with general information and explain how to reach our team.';
    }
    if (/\b(?:do not|don['’]t|never|stop)\s+(?:call|contact)(?:ing)?\b|\bno\s+callback\b|\b(?:do not|don['’]t)\s+(?:want|need)\s+(?:a\s+)?callback\b/i.test(message)) {
      return 'Understood. I will not arrange a callback. You can contact our team directly if you change your mind.';
    }
    if (/\b(?:call me back|call back|callback|leave (?:a )?message|speak (?:to|with) (?:a |the )?(?:human|person|team))\b/i.test(message)) {
      return 'I can explain how to request a callback, but this offline chat cannot send or schedule one. Would you like to contact our team directly? Please do not share sensitive information here.';
    }
    if (/\b(?:cancel|reschedule)\b/i.test(message) && /\b(?:appointment|visit|booking)\b/i.test(message) && !/\b(?:policy|fee|hours|notice)\b/i.test(message)) {
      return "I'd be happy to help with scheduling. This offline chat cannot cancel or reschedule an appointment. Please contact our team to confirm the change.";
    }
    if (/\b(?:book|schedule|make|request|need|want)\b/i.test(message) && /\b(?:appointment|visit)\b/i.test(message) && !/\b(?:policy|fee|hours|notice)\b/i.test(message)) {
      return "I'd be happy to help with scheduling. What day and appointment type would you prefer? Our team must confirm availability; this offline chat cannot book an appointment.";
    }
    if (/\b(?:new client|new patient|intake|register|registering)\b/i.test(message)) {
      return 'Welcome! I can help you get started with intake. Please use our approved secure intake process with the team; do not share your date of birth, insurance details, or other sensitive information in this offline chat.';
    }
    if (grounding) {
      return 'Thanks for reaching out. ' + this.summarize(grounding.body) + ' Is there anything else I can help you with? You can contact our team directly if needed.';
    }
    if (/\b(?:appointment|schedule|reschedule|cancel|booking)\b/i.test(message)) {
      return "I'd be happy to help with scheduling. Our team must confirm any appointment; this offline chat cannot check availability or make changes. What type of appointment information do you need?";
    }
    return "Thanks for your message. I can help with general information about appointments and intake. Could you tell me a little more about what you need? Please contact our team directly for urgent requests.";
  }

  private scheduling(message: string): string {
    if (/\b(?:cancel|reschedule)\b/i.test(message)) {
      return 'This offline scheduling assistant cannot change or cancel an appointment. Please contact the scheduling team to confirm the change.';
    }
    const hasDate = /\b(mon|tue|wed|thu|fri|sat|sun|today|tomorrow|\d{1,2}[:/])/i.test(message);
    if (hasDate) {
      return 'Got it. Our scheduling team must check the clinician’s availability and confirm the slot. This offline chat cannot reserve an appointment. Which appointment type is this — individual, intake, or telehealth?';
    }
    return 'I can help gather your preferences. What date and time would you prefer, and with which clinician? Our team must confirm availability before booking; this offline chat cannot make a reservation.';
  }

  private intake(userTurns: number): string {
    const steps = [
      'Thank you for starting your intake with us. First, could you share your full legal name?',
      'Thank you. What is your date of birth?',
      'Great. What is the best phone number and email to reach you?',
      'What brings you in today — briefly, what would you like support with?',
      'Lastly, do you have insurance you’d like to use? If so, which carrier and member ID?',
      'Thank you — that’s everything I need to get you started. A team member will follow up to confirm your first appointment.',
    ];
    return steps[Math.min(userTurns, steps.length - 1)];
  }

  private clinical(message: string): string {
    if (!message) {
      return 'Share the key points from the session and I’ll help you structure them into a note (BIRP, DAP, or SOAP). Which format would you like?';
    }
    return `Here’s a structured starting point based on what you shared:\n\n• Presentation: ${this.summarize(message)}\n• Intervention: (document techniques used)\n• Response: (client’s response and engagement)\n• Plan: (next steps and homework)\n\nWould you like this formatted as a BIRP, DAP, or SOAP note?`;
  }

  private knowledge(message: string, grounding?: KnowledgeSnippet): string {
    if (grounding) {
      return `${grounding.title}: ${this.summarize(grounding.body)}`;
    }
    return "I couldn’t find that in our knowledge base. I can connect you with a team member who can help — would you like that?";
  }

  private general(message: string, grounding?: KnowledgeSnippet): string {
    if (grounding) return this.summarize(grounding.body);
    if (!message) return "Hi, I'm Jessie. How can I help?";
    return `I understand you’re asking about “${this.summarize(message)}”. I can help with scheduling, intake, documentation, and general questions — could you tell me a bit more so I can point you in the right direction?`;
  }
}
