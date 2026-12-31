import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectLanguageFromUtterance,
  getCancelDeclinedText,
  getCancelledSuccessText,
  getCannotCancelText,
  getConfirmationQuestionText,
  getConnectionErrorSpeech,
  getGreetingText,
  getHandoffReplyText,
  getSilenceCheckInText,
  getSilenceGoodbyeText,
  resolveReplyLanguage,
} from '../shared/localizedReplies.ts';
import {
  containsUnauthorizedCancelledClaim,
  containsUnauthorizedReturnClaim,
} from '../shared/orderTools.ts';

test('detectLanguageFromUtterance and resolveReplyLanguage handle English, Hindi, Hinglish, and digit-only follow-ups', () => {
  assert.strictEqual(detectLanguageFromUtterance('Where is my order?'), 'English');
  assert.strictEqual(detectLanguageFromUtterance('मेरा ऑर्डर कहाँ है?'), 'Hindi');
  assert.strictEqual(detectLanguageFromUtterance('Mera order cancel karna hai.'), 'Hinglish');
  assert.strictEqual(detectLanguageFromUtterance('1177'), null);

  // Digit-only turn preserves lastDetectedLanguage during Auto-detect
  assert.strictEqual(
    resolveReplyLanguage({
      setting: 'Auto-detect',
      utterance: '1177',
      lastDetectedLanguage: 'Hindi',
    }),
    'Hindi',
  );
  // Mid-call switch from English to Hinglish
  assert.strictEqual(
    resolveReplyLanguage({
      setting: 'Auto-detect',
      utterance: 'Mera order cancel karna hai.',
      lastDetectedLanguage: 'English',
    }),
    'Hinglish',
  );
  // Explicit setting overrides utterance
  assert.strictEqual(
    resolveReplyLanguage({
      setting: 'Hindi',
      utterance: 'Hello',
      lastDetectedLanguage: 'English',
    }),
    'Hindi',
  );
});

test('All fixed server and client replies have natural English, Hindi, and Hinglish variants', () => {
  const ord103 = { orderId: 'ORD-103', item: 'Green Tea Face Wash + Toner' };
  const ord101 = {
    orderId: 'ORD-101',
    item: 'Vitamin C Serum (30ml)',
    status: 'Out for Delivery' as const,
  };

  for (const lang of ['English', 'Hindi', 'Hinglish'] as const) {
    assert.ok(getGreetingText(lang).length > 10);
    assert.ok(getConnectionErrorSpeech(lang).length > 10);
    assert.match(getConfirmationQuestionText(ord103, lang), /ORD-103/);
    assert.match(getCancelledSuccessText(ord103, lang), /ORD-103/);
    assert.match(getCancelDeclinedText('ORD-103', ord103.item, lang), /ORD-103/);
    assert.match(getCannotCancelText(ord101, lang), /ORD-101/);
    assert.ok(getHandoffReplyText({ verified: false, reasonCode: 'CUSTOMER_REQUESTED_HUMAN', language: lang }).length > 10);
    assert.ok(getSilenceCheckInText(lang).length > 10);
    assert.ok(getSilenceGoodbyeText(lang).length > 10);
  }

  // Hindi variants use Devanagari
  assert.match(getConfirmationQuestionText(ord103, 'Hindi'), /[\u0900-\u097F]/);
  assert.match(getCancelledSuccessText(ord103, 'Hindi'), /रद्द कर दिया गया है/);
  assert.match(getCannotCancelText(ord101, 'Hindi'), /दरवाज़े पर/);
  assert.match(getSilenceCheckInText('Hindi'), /[\u0900-\u097F]/);
  assert.match(getSilenceGoodbyeText('Hindi'), /[\u0900-\u097F]/);
  // Exact English & Hinglish greeting/silence phrases
  assert.strictEqual(
    getGreetingText('Hinglish'),
    'Hello! Aura Skincare support se Aria. Bataiye, kaise madad karun?',
  );
  assert.strictEqual(getSilenceCheckInText('Hinglish'), 'Kya aap mujhe sun pa rahe hain?');
  assert.strictEqual(
    getSilenceGoodbyeText('Hinglish'),
    'Lagta hai abhi aap busy hain, isliye main call band kar rahi hoon. Jab chahein, dobara call karein.',
  );
  assert.strictEqual(getSilenceCheckInText('English'), 'Are you still with me?');
  assert.strictEqual(
    getSilenceGoodbyeText('English'),
    "I haven't heard from you, so I'll close this call now. Do call us again whenever you need help.",
  );
  // Hinglish variants include door refusal clearly
  assert.match(getCannotCancelText(ord101, 'Hinglish'), /darwaze par.*refuse/i);
});

test('Unauthorized cancelled and return-created guards catch English, Hindi, and Hinglish false claims without false positives', () => {
  // False claims blocked
  assert.strictEqual(
    containsUnauthorizedCancelledClaim('मैंने आपका ऑर्डर रद्द कर दिया है।', {
      toolSucceeded: false,
      verifiedOrderStatus: 'Processing',
    }),
    true,
  );
  assert.strictEqual(
    containsUnauthorizedCancelledClaim('Aapka order cancel ho gaya hai.', {
      toolSucceeded: false,
      verifiedOrderStatus: 'Processing',
    }),
    true,
  );
  assert.strictEqual(
    containsUnauthorizedReturnClaim('मैंने आपका रिटर्न बना दिया है।'),
    true,
  );
  assert.strictEqual(
    containsUnauthorizedReturnClaim('Aapka return create kar diya hai.'),
    true,
  );

  // Valid confirmation questions and refusals are allowed cleanly
  assert.strictEqual(
    containsUnauthorizedCancelledClaim(
      getConfirmationQuestionText({ orderId: 'ORD-103', item: 'Face Wash' }, 'Hindi'),
      { toolSucceeded: false, verifiedOrderStatus: 'Processing' },
    ),
    false,
  );
  assert.strictEqual(
    containsUnauthorizedCancelledClaim(
      getCannotCancelText({ orderId: 'ORD-101', item: 'Serum', status: 'Out for Delivery' }, 'Hinglish'),
      { toolSucceeded: false, verifiedOrderStatus: 'Out for Delivery' },
    ),
    false,
  );
  assert.strictEqual(
    containsUnauthorizedReturnClaim('Main directly return create nahi kar sakti.'),
    false,
  );
});

test('Auto-detect conservatively distinguishes Devanagari Hinglish from pure Hindi while explicit Hinglish always stays Hinglish', () => {
  // Pure Hindi sentences (including common domain word "ऑर्डर" / "डिलीवरी") stay Hindi
  assert.strictEqual(detectLanguageFromUtterance('मेरा ऑर्डर कहाँ है?'), 'Hindi');
  assert.strictEqual(detectLanguageFromUtterance('मेरे ऑर्डर की डिलीवरी कब होगी?'), 'Hindi');
  assert.strictEqual(detectLanguageFromUtterance('कृपया मेरा ऑर्डर रद्द कर दीजिए।'), 'Hindi');
  assert.strictEqual(detectLanguageFromUtterance('मेरा सामान टूटा हुआ आया है, सहायता करें।'), 'Hindi');
  assert.strictEqual(detectLanguageFromUtterance('ORD-103 कहाँ है?'), 'Hindi');

  // Conservative Devanagari-English lexical cues and mixed script detect Hinglish
  assert.strictEqual(detectLanguageFromUtterance('मेरा ऑर्डर चेक करो'), 'Hinglish');
  assert.strictEqual(detectLanguageFromUtterance('मेरा ऑर्डर कैंसिल करना है'), 'Hinglish');
  assert.strictEqual(detectLanguageFromUtterance('प्लीज रिटर्न पॉलिसी बताइए'), 'Hinglish');
  assert.strictEqual(detectLanguageFromUtterance('शिपिंग चार्ज कितना है?'), 'Hinglish');
  assert.strictEqual(detectLanguageFromUtterance('मेरा ORD-103 cancel कर दो'), 'Hinglish');

  // Single repeated secondary word shouldn't be misread as 2 distinct Hinglish cues
  assert.strictEqual(detectLanguageFromUtterance('ऑफर के बारे में बताएं, कोई ऑफर है?'), 'Hindi');

  // Explicitly selected Hinglish preserves Hinglish replies regardless of Devanagari script
  assert.strictEqual(
    resolveReplyLanguage({
      setting: 'Hinglish',
      utterance: 'मेरा ऑर्डर कहाँ है?',
      lastDetectedLanguage: 'Hindi',
    }),
    'Hinglish',
  );
});
