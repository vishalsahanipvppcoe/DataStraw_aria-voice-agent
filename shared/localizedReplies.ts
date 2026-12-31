import type { AuraOrder } from './orders.ts';

export type SupportedReplyLanguage = 'English' | 'Hindi' | 'Hinglish';
export type VoiceLanguageSetting = 'Auto-detect' | SupportedReplyLanguage;

const HINGLISH_HINT_RE =
  /\b(?:mera|meri|mere|kya|hai|hain|nahi|nahin|haan|haanji|han|hanji|karo|karna|kardo|mat|batao|bataiye|kab|kahan|kahaan|kaise|kitna|ruko|dhanyavaad|bhai|yaar|chahiye|hogaya|aaya|toota|kharab|krna|krdo|bhejo|dikhao|rakho|sakta|sakti|karke|waala|wala|mujhe|aapka|aapki)\b/i;

const DEVANAGARI_STRONG_ENGLISH_RE =
  /(?:^|[\s.,?!;:'"()\-।])(?:कैंसिल|कैंसल|चेक|प्लीज|प्लीज़|एक्सप्लेन|कन्फर्म|कन्फ़र्म|ट्रैक|ट्रेक|स्टेटस|हेल्प|कनेक्ट|रिप्लेस|रिप्लेसमेंट|डैमेज|डैमेज्ड|सॉरी|थैंक|थैंक्स)(?=$|[\s.,?!;:'"()\-।])/u;

const DEVANAGARI_MIXED_ENGLISH_RE =
  /(?:^|[\s.,?!;:'"()\-।])(?:रिटर्न|रिफंड|शिपिंग|पॉलिसी|चार्ज|एजेंट|ह्यूमन|डिस्काउंट|ऑफर|ऑफ़र|कस्टमर|सपोर्ट|ब्रोकन|ब्रोकेन|प्राइस)(?=$|[\s.,?!;:'"()\-।])/gu;

const MIXED_SCRIPT_ENGLISH_RE =
  /\b(?:cancel|check|return|refund|replace|replacement|damaged|broken|shipping|delivery|track|status|please|help|agent|human|policy|explain|discount|offer|confirm|sorry|thanks)\b/i;

export function detectLanguageFromUtterance(text: string): SupportedReplyLanguage | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  if (/[\u0900-\u097F]/.test(trimmed)) {
    if (
      MIXED_SCRIPT_ENGLISH_RE.test(trimmed) ||
      DEVANAGARI_STRONG_ENGLISH_RE.test(trimmed)
    ) {
      return 'Hinglish';
    }
    const mixedHits = new Set(
      (trimmed.match(DEVANAGARI_MIXED_ENGLISH_RE) ?? []).map((token) =>
        token.replace(/^[\s.,?!;:'"()\-।]+/, ''),
      ),
    );
    if (mixedHits.size >= 2) {
      return 'Hinglish';
    }
    return 'Hindi';
  }
  if (HINGLISH_HINT_RE.test(trimmed)) {
    return 'Hinglish';
  }
  if (/[A-Za-z]{2,}/.test(trimmed)) {
    return 'English';
  }
  return null;
}

export function resolveReplyLanguage(params: {
  setting: VoiceLanguageSetting;
  utterance: string;
  lastDetectedLanguage: SupportedReplyLanguage | null;
}): SupportedReplyLanguage {
  if (params.setting !== 'Auto-detect') {
    return params.setting;
  }
  return (
    detectLanguageFromUtterance(params.utterance) ??
    params.lastDetectedLanguage ??
    'English'
  );
}

export function getGreetingText(language: VoiceLanguageSetting): string {
  switch (language) {
    case 'Hindi':
      return 'नमस्ते! मैं औरा स्किनकेयर सपोर्ट से आर्या हूँ। बताइए, आज मैं आपकी क्या मदद कर सकती हूँ?';
    case 'Hinglish':
      return 'Hello! Aura Skincare support se Aria. Bataiye, kaise madad karun?';
    default:
      return "Hello! I'm Aria from Aura Skincare support. How can I help you today?";
  }
}

export function getConnectionErrorSpeech(language: VoiceLanguageSetting): string {
  switch (language) {
    case 'Hindi':
      return 'माफ़ कीजिए, कनेक्शन में दिक्कत आ गई। कृपया फिर से बोलिए।';
    case 'Hinglish':
      return 'Sorry, connection mein issue aa gaya. Please phir se boliye.';
    default:
      return 'Sorry, I hit a connection issue. Please say that again.';
  }
}

export function getConfirmationQuestionText(
  order: Pick<AuraOrder, 'orderId' | 'item'>,
  language: SupportedReplyLanguage,
): string {
  switch (language) {
    case 'Hindi':
      return `पुष्टि करने के लिए पूछ रही हूँ, क्या आप चाहते हैं कि मैं ऑर्डर ${order.orderId} (${order.item}) को रद्द कर दूँ? कृपया हाँ बोलकर पुष्टि करें।`;
    case 'Hinglish':
      return `Confirm karne ke liye pooch rahi hoon, kya aap order ${order.orderId} (${order.item}) cancel karwana chahte hain? Please haan boliye confirm karne ke liye.`;
    default:
      return `Just to confirm, would you like me to cancel order ${order.orderId} for ${order.item}? Please say yes to confirm.`;
  }
}

export function getCancelledSuccessText(
  order: Pick<AuraOrder, 'orderId' | 'item'>,
  language: SupportedReplyLanguage,
): string {
  switch (language) {
    case 'Hindi':
      return `हो गया। आपका ऑर्डर ${order.orderId} (${order.item}) रद्द कर दिया गया है।`;
    case 'Hinglish':
      return `Ho gaya. Aapka order ${order.orderId} (${order.item}) cancel kar diya gaya hai.`;
    default:
      return `Done. Your order ${order.orderId} for ${order.item} has been cancelled.`;
  }
}

export function getCancelDeclinedText(
  orderId: string,
  item: string | null,
  language: SupportedReplyLanguage,
): string {
  const itemText = item ? ` (${item})` : '';
  switch (language) {
    case 'Hindi':
      return `ठीक है, मैं आपका ऑर्डर ${orderId}${itemText} बिना किसी बदलाव के चालू रखूँगी। आज मैं आपकी और क्या मदद कर सकती हूँ?`;
    case 'Hinglish':
      return `Theek hai, main aapka order ${orderId}${itemText} bina kisi change ke active rakhungi. Aaj aur kya madad kar sakti hoon?`;
    default:
      return `Okay, I will keep order ${orderId}${itemText} active without making any changes. How else can I help you today?`;
  }
}

export function getCannotCancelText(
  order: Pick<AuraOrder, 'orderId' | 'item' | 'status'>,
  language: SupportedReplyLanguage,
): string {
  if (order.status === 'Out for Delivery') {
    switch (language) {
      case 'Hindi':
        return `माफ़ कीजिए, मैं ऑर्डर ${order.orderId} (${order.item}) को रद्द नहीं कर सकती क्योंकि यह पहले से आउट फॉर डिलीवरी है। हालांकि, डिलीवरी के समय आप दरवाज़े पर इसे लेने से मना कर सकते हैं।`;
      case 'Hinglish':
        return `Sorry, main order ${order.orderId} (${order.item}) cancel nahi kar sakti kyunki yeh already Out for Delivery hai. Lekin delivery ke time aap darwaze par ise refuse kar sakte hain.`;
      default:
        return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it is already Out for Delivery. However, you can refuse the package at your door when it arrives.`;
    }
  }
  if (order.status === 'Shipped') {
    switch (language) {
      case 'Hindi':
        return `माफ़ कीजिए, मैं ऑर्डर ${order.orderId} (${order.item}) को रद्द नहीं कर सकती क्योंकि यह पहले से शिप हो चुका है। हालांकि, डिलीवरी के समय आप दरवाज़े पर इसे लेने से मना कर सकते हैं।`;
      case 'Hinglish':
        return `Sorry, main order ${order.orderId} (${order.item}) cancel nahi kar sakti kyunki yeh already Shipped ho chuka hai. Lekin delivery ke time aap darwaze par ise refuse kar sakte hain.`;
      default:
        return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it has already Shipped. However, you can refuse the package at your door when it arrives.`;
    }
  }
  if (order.status === 'Delivered') {
    switch (language) {
      case 'Hindi':
        return `माफ़ कीजिए, ऑर्डर ${order.orderId} (${order.item}) पहले ही डिलीवर हो चुका है, इसलिए इसे रद्द नहीं किया जा सकता। अगर यह 7 दिनों के भीतर बिना खुला हुआ है या 48 घंटों में टूटा मिला है, तो मैं आगे की मदद या ह्यूमन एजेंट से बात करा सकती हूँ।`;
      case 'Hinglish':
        return `Sorry, order ${order.orderId} (${order.item}) already Delivered hai, isliye cancel nahi ho sakta. Agar yeh 7 days ke andar unopened hai ya 48 hours mein damaged aaya hai, toh main return options ya human agent se connect kar sakti hoon.`;
      default:
        return `I'm sorry, I can't cancel order ${order.orderId} for ${order.item} because it has already been Delivered. If it is unopened within 7 days or arrived damaged within 48 hours, I can help check return options or connect you to a human agent.`;
    }
  }
  switch (language) {
    case 'Hindi':
      return `ऑर्डर ${order.orderId} (${order.item}) पहले से ही रद्द है।`;
    case 'Hinglish':
      return `Order ${order.orderId} (${order.item}) already Cancelled hai.`;
    default:
      return `Order ${order.orderId} for ${order.item} is already Cancelled.`;
  }
}

export function getCancelAuthText(
  kind: 'NEEDS_VERIFICATION' | 'MISMATCH_ORDER' | 'NOT_FOUND',
  language: SupportedReplyLanguage,
  requestedOrderId?: string,
): string {
  if (kind === 'MISMATCH_ORDER' && requestedOrderId) {
    switch (language) {
      case 'Hindi':
        return `मैं एक बार में केवल एक सत्यापित ऑर्डर संभाल सकती हूँ। ${requestedOrderId} जांचने के लिए कृपया ऑर्डर आईडी और फ़ोन के आखिरी 4 अंक बताएं।`;
      case 'Hinglish':
        return `Main ek baar mein sirf ek verified order handle kar sakti hoon. ${requestedOrderId} check karne ke liye please uski order ID aur phone ke last 4 digits bataiye.`;
      default:
        return `I can only manage one verified order at a time. To check ${requestedOrderId}, please share ${requestedOrderId} along with the last 4 digits of its phone number.`;
    }
  }
  if (kind === 'NOT_FOUND') {
    switch (language) {
      case 'Hindi':
        return 'मुझे यह ऑर्डर नहीं मिला। कृपया अपनी ऑर्डर आईडी और फ़ोन के आखिरी 4 अंक फिर से बताएं।';
      case 'Hinglish':
        return 'Mujhe yeh order nahi mila. Please apni order ID aur phone ke last 4 digits phir se bataiye.';
      default:
        return "I couldn't find that order to cancel. Please share your order ID and the last 4 digits of your phone number.";
    }
  }
  switch (language) {
    case 'Hindi':
      return 'ऑर्डर रद्द करने से पहले मुझे इसे सत्यापित करना होगा। कृपया अपनी ऑर्डर आईडी और फ़ोन के आखिरी 4 अंक बताएं।';
    case 'Hinglish':
      return 'Order cancel karne se pehle mujhe verify karna hoga. Please apni order ID aur phone ke last 4 digits bataiye.';
    default:
      return 'Before I can cancel an order, I need to verify it first. Please share your order ID and the last 4 digits of your phone number.';
  }
}

export function getHandoffReplyText(params: {
  verified: boolean;
  reasonCode: string;
  language: SupportedReplyLanguage;
}): string {
  const { verified, reasonCode, language } = params;
  if (!verified) {
    if (reasonCode === 'DAMAGED_PRODUCT') {
      switch (language) {
        case 'Hindi':
          return 'मैं आपको अभी एक ह्यूमन सपोर्ट एजेंट से जोड़ रही हूँ। अगर डिलीवरी को 48 घंटे नहीं हुए हैं, तो कृपया फ़ोटो और अपनी ऑर्डर आईडी तैयार रखें।';
        case 'Hinglish':
          return 'Main aapko abhi ek human support agent se connect kar rahi hoon. Agar delivery 48 hours ke andar hui hai, toh please photos aur apni order ID ready rakhiye.';
        default:
          return "I'm connecting you to a human support agent now. If it's within 48 hours of delivery, please keep photos ready and have your order ID handy.";
      }
    }
    switch (language) {
      case 'Hindi':
        return 'मैं आपको अभी एक ह्यूमन सपोर्ट एजेंट से जोड़ रही हूँ और आपका अनुरोध साझा कर रही हूँ ताकि आपको दोहराना न पड़े।';
      case 'Hinglish':
        return 'Main aapko abhi ek human support agent se connect kar rahi hoon aur aapki request share kar rahi hoon taaki aapko repeat na karna pade.';
      default:
        return "I'm connecting you to a human support agent now and sharing your request so you don't need to repeat yourself.";
    }
  }

  if (reasonCode === 'DAMAGED_PRODUCT') {
    switch (language) {
      case 'Hindi':
        return 'आपकी डिलीवरी 48 घंटों के भीतर है, इसलिए कृपया रिप्लेसमेंट के लिए फ़ोटो तैयार रखें। मैं आपको अभी ह्यूमन सपोर्ट एजेंट से जोड़ रही हूँ और सारांश साझा कर रही हूँ।';
      case 'Hinglish':
        return 'Aapki delivery 48 hours ke andar hai, isliye replacement ke liye please photos ready rakhiye. Main aapko abhi human agent se connect karke summary share kar rahi hoon.';
      default:
        return "Since your delivery is within the 48-hour window, please keep photos ready for a replacement. I'm connecting you to a human support agent now and sharing your summary so you won't need to repeat yourself.";
    }
  }

  if (reasonCode === 'DAMAGED_PAST_48H') {
    switch (language) {
      case 'Hindi':
        return 'हमारी टूटे सामान की नीति के अनुसार 48 घंटों के भीतर रिपोर्ट करना ज़रूरी है, इसलिए मैं रिप्लेसमेंट का वादा नहीं कर सकती। मैं आपकी बात अभी ह्यूमन एजेंट से करा रही हूँ।';
      case 'Hinglish':
        return 'Hamari damaged-item policy ke mutabik 48 hours ke andar report karna zaroori hai, isliye main replacement promise nahi kar sakti. Main aapko review ke liye abhi human agent se connect kar rahi hoon.';
      default:
        return "Our damaged-item replacement policy requires reporting within 48 hours of delivery, so I cannot promise a replacement. I'm connecting you to a human support agent now to review your case without making you repeat yourself.";
    }
  }

  if (reasonCode === 'RETURN_FOLLOWUP') {
    switch (language) {
      case 'Hindi':
        return 'मैं आपके सत्यापित ऑर्डर विवरण के साथ आपको ह्यूमन सपोर्ट एजेंट से जोड़ रही हूँ ताकि वे अगले कदम में मदद कर सकें।';
      case 'Hinglish':
        return 'Main aapke verified order details ke saath aapko human agent se connect kar rahi hoon taaki woh aage ki process mein madad kar sakein.';
      default:
        return "I'm connecting you to a human support agent now with your verified order details so they can assist with the next steps without you repeating yourself.";
    }
  }

  switch (language) {
    case 'Hindi':
      return 'मैं आपको अभी ह्यूमन सपोर्ट एजेंट से जोड़ रही हूँ और आपका सत्यापित सारांश साझा कर रही हूँ ताकि आपको दोहराना न पड़े।';
    case 'Hinglish':
      return 'Main aapko abhi human support agent se connect kar rahi hoon aur aapki verified summary share kar rahi hoon taaki aapko repeat na karna pade.';
    default:
      return "I'm connecting you to a human support agent now and sharing your verified summary so you won't need to repeat yourself.";
  }
}

export function getGuardFallbackText(
  kind: 'RETURN_ELIGIBLE' | 'RETURN_GENERAL' | 'UNVERIFIED_CANCEL',
  language: SupportedReplyLanguage,
): string {
  if (kind === 'RETURN_ELIGIBLE') {
    switch (language) {
      case 'Hindi':
        return 'आगे बढ़ने से पहले कृपया बताएं कि क्या प्रोडक्ट बिना खुला और बिना इस्तेमाल किया हुआ अपनी मूल पैकिंग में है। योग्य होने पर मैं आपको ह्यूमन एजेंट से जोड़ सकती हूँ।';
      case 'Hinglish':
        return 'Aage badhne se pehle please confirm kijiye ki product unopened aur unused original packaging mein hai ya nahi. Eligible hone par main aapko human agent se connect kar sakti hoon.';
      default:
        return 'Before checking next steps, please confirm if the product is unopened and unused in its original packaging. I can connect you to a human agent if it qualifies for a return.';
    }
  }
  if (kind === 'RETURN_GENERAL') {
    switch (language) {
      case 'Hindi':
        return 'मैं सीधे रिटर्न नहीं बना सकती। रिटर्न केवल डिलीवरी के 7 दिनों के भीतर बिना खुले सामान पर मान्य है, या मैं आपको ह्यूमन एजेंट से जोड़ सकती हूँ।';
      case 'Hinglish':
        return 'Main directly return create nahi kar sakti. Returns sirf delivery ke 7 days ke andar unopened items par accepted hain, ya main aapko human agent se connect kar sakti hoon.';
      default:
        return 'I cannot create a return directly. Returns are accepted only within 7 days of delivery for unopened, unused items in original packaging, or I can connect you to a human agent.';
    }
  }
  switch (language) {
    case 'Hindi':
      return 'मैंने अभी किसी ऑर्डर में बदलाव नहीं किया है। कृपया पहले अपनी ऑर्डर आईडी और फ़ोन के आखिरी 4 अंक बताएं।';
    case 'Hinglish':
      return 'Maine abhi kisi order mein change nahi kiya hai. Please pehle apni order ID aur phone ke last 4 digits bataiye.';
    default:
      return "I haven't changed any order yet. Please share your order ID and the last 4 digits of your phone number so I can verify it first.";
  }
}

export function getNoActiveDiscountText(language: SupportedReplyLanguage): string {
  switch (language) {
    case 'Hindi':
      return 'माफ़ कीजिए, अभी हमारे पास कोई सक्रिय डिस्काउंट या प्रमोशनल ऑफ़र नहीं है। क्या मैं आपके किसी ऑर्डर या प्रोडक्ट की जानकारी में मदद कर सकती हूँ?';
    case 'Hinglish':
      return 'Sorry, abhi hamare paas koi active discount ya offer nahi hai. Kya main aapke kisi order ya product ke baare mein help kar sakti hoon?';
    default:
      return "I'm sorry, there is no active discount or promotional offer available right now. Is there anything else I can help you with regarding an order or product?";
  }
}

export function getDamageVerificationPromptText(
  language: SupportedReplyLanguage,
  rememberedOrderId: string | null,
): string {
  if (rememberedOrderId) {
    switch (language) {
      case 'Hindi':
        return `यह सुनकर खेद है। ${rememberedOrderId} की डिलीवरी जांचने के लिए कृपया अपने फ़ोन नंबर के आखिरी 4 अंक बताएं।`;
      case 'Hinglish':
        return `Yeh sunkar bura laga. ${rememberedOrderId} ki delivery check karne ke liye please apne phone number ke last 4 digits bataiye.`;
      default:
        return `I'm sorry your order arrived damaged. To check ${rememberedOrderId} against our 48-hour replacement window, could you please share the last 4 digits of your phone number?`;
    }
  }
  switch (language) {
    case 'Hindi':
      return 'यह सुनकर खेद है। आगे मदद करने और 48 घंटे की डिलीवरी जांचने के लिए कृपया अपनी ऑर्डर आईडी और फ़ोन के आखिरी 4 अंक बताएं।';
    case 'Hinglish':
      return 'Yeh sunkar bura laga. Aage madad karne aur 48-hour delivery window check karne ke liye please apni order ID aur phone ke last 4 digits bataiye.';
    default:
      return "I'm sorry to hear your item arrived damaged. Before I connect you, could you please share your order ID and the last 4 digits of your phone number so I can check delivery timing?";
  }
}

export function getServerChatErrorText(
  kind: 'AUTH' | 'RATE_LIMIT' | 'UNAVAILABLE',
  language: SupportedReplyLanguage,
): string {
  if (kind === 'AUTH') {
    switch (language) {
      case 'Hindi':
        return 'सर्वर एआई सेटिंग में समस्या है। कृपया कुछ समय बाद प्रयास करें।';
      case 'Hinglish':
        return 'Server AI configuration mein issue hai. Please thodi der baad try karein.';
      default:
        return 'Server AI configuration needs attention. Please try again later.';
    }
  }
  if (kind === 'RATE_LIMIT') {
    switch (language) {
      case 'Hindi':
        return 'अभी बहुत सारे अनुरोध आ रहे हैं। कृपया एक पल रुककर फिर बोलिए।';
      case 'Hinglish':
        return 'Abhi rate limit ke kaaran thoda busy hai. Please ek second ruk kar phir boliye.';
      default:
        return 'Aria is temporarily busy due to rate limits. Please wait a moment and try again.';
    }
  }
  switch (language) {
    case 'Hindi':
      return 'अभी एआई सेवा से संपर्क नहीं हो सका। कृपया फिर से बोलकर प्रयास करें।';
    case 'Hinglish':
      return 'Abhi AI service se connect nahi ho paaya. Please phir se bolkar try karein.';
    default:
      return "Aria couldn't reach the AI service just now. Please try speaking again.";
  }
}

export function getSilenceCheckInText(language: VoiceLanguageSetting): string {
  switch (language) {
    case 'Hindi':
      return 'क्या आप मुझे सुन पा रहे हैं?';
    case 'Hinglish':
      return 'Kya aap mujhe sun pa rahe hain?';
    default:
      return 'Are you still with me?';
  }
}

export function getSilenceGoodbyeText(language: VoiceLanguageSetting): string {
  switch (language) {
    case 'Hindi':
      return 'मुझे आपकी तरफ़ से कोई जवाब नहीं मिला, इसलिए मैं अभी यह कॉल बंद कर रही हूँ। जब भी आपको मदद की ज़रूरत हो, कृपया दोबारा कॉल करें।';
    case 'Hinglish':
      return 'Lagta hai abhi aap busy hain, isliye main call band kar rahi hoon. Jab chahein, dobara call karein.';
    default:
      return "I haven't heard from you, so I'll close this call now. Do call us again whenever you need help.";
  }
}

export function getCallLimitGoodbyeText(language: VoiceLanguageSetting): string {
  switch (language) {
    case 'Hindi':
      return 'हम इस डेमो कॉल की अधिकतम सीमा तक पहुँच गए हैं। कृपया आगे की सहायता के लिए दोबारा कॉल करें या ह्यूमन सपोर्ट से जुड़ें। नमस्ते!';
    case 'Hinglish':
      return 'Hum is demo call ki maximum limit tak pahunch gaye hain. Aage ki help ke liye please dobara call karein ya human support se baat karein. Namaste!';
    default:
      return 'We have reached the maximum length for this demo call. Please start a new call if you need anything else. Take care!';
  }
}
