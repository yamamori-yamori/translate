/**
 * 対応言語一覧（70言語以上・よく使う言語を上部にピン留め）
 * Gemini Live Translate (gemini-4-live-translate) の BCP-47 言語コードを想定。
 */

export const PINNED_LANGUAGES = [
  { code: 'vi', nativeName: 'Tiếng Việt', jaName: 'ベトナム語', pttLabel: 'Nhấn giữ để nói' },
  { code: 'ja', nativeName: '日本語', jaName: '日本語', pttLabel: '長押しして話す' },
  { code: 'en', nativeName: 'English', jaName: '英語', pttLabel: 'Hold to speak' },
  { code: 'zh-CN', nativeName: '中文 (简体)', jaName: '中国語（簡体）', pttLabel: '按住说话' },
  { code: 'zh-TW', nativeName: '中文 (繁體)', jaName: '中国語（繁體）', pttLabel: '按住說話' },
  { code: 'ko', nativeName: '한국어', jaName: '韓国語', pttLabel: '누르고 말하기' },
  { code: 'th', nativeName: 'ไทย', jaName: 'タイ語', pttLabel: 'กดค้างไว้เพื่อพูด' },
];

export const OTHER_LANGUAGES = [
  { code: 'af', nativeName: 'Afrikaans', jaName: 'アフリカーンス語' },
  { code: 'sq', nativeName: 'Shqip', jaName: 'アルバニア語' },
  { code: 'am', nativeName: 'አማርኛ', jaName: 'アムハラ語' },
  { code: 'ar', nativeName: 'العربية', jaName: 'アラビア語', pttLabel: 'اضغط مع الاستمرار للتحدث' },
  { code: 'hy', nativeName: 'Հայերեն', jaName: 'アルメニア語' },
  { code: 'az', nativeName: 'Azərbaycan', jaName: 'アゼルバイジャン語' },
  { code: 'eu', nativeName: 'Euskara', jaName: 'バスク語' },
  { code: 'be', nativeName: 'Беларуская', jaName: 'ベラルーシ語' },
  { code: 'bn', nativeName: 'বাংলা', jaName: 'ベンガル語' },
  { code: 'bs', nativeName: 'Bosanski', jaName: 'ボスニア語' },
  { code: 'bg', nativeName: 'Български', jaName: 'ブルガリア語' },
  { code: 'my', nativeName: 'မြန်မာ', jaName: 'ミャンマー語' },
  { code: 'ca', nativeName: 'Català', jaName: 'カタルーニャ語' },
  { code: 'hr', nativeName: 'Hrvatski', jaName: 'クロアチア語' },
  { code: 'cs', nativeName: 'Čeština', jaName: 'チェコ語' },
  { code: 'da', nativeName: 'Dansk', jaName: 'デンマーク語' },
  { code: 'nl', nativeName: 'Nederlands', jaName: 'オランダ語' },
  { code: 'et', nativeName: 'Eesti', jaName: 'エストニア語' },
  { code: 'fil', nativeName: 'Filipino', jaName: 'フィリピン語' },
  { code: 'fi', nativeName: 'Suomi', jaName: 'フィンランド語' },
  { code: 'fr', nativeName: 'Français', jaName: 'フランス語', pttLabel: 'Maintenir pour parler' },
  { code: 'gl', nativeName: 'Galego', jaName: 'ガリシア語' },
  { code: 'ka', nativeName: 'ქართული', jaName: 'ジョージア語' },
  { code: 'de', nativeName: 'Deutsch', jaName: 'ドイツ語', pttLabel: 'Zum Sprechen halten' },
  { code: 'el', nativeName: 'Ελληνικά', jaName: 'ギリシャ語' },
  { code: 'gu', nativeName: 'ગુજરાતી', jaName: 'グジャラート語' },
  { code: 'he', nativeName: 'עברית', jaName: 'ヘブライ語' },
  { code: 'hi', nativeName: 'हिन्दी', jaName: 'ヒンディー語' },
  { code: 'hu', nativeName: 'Magyar', jaName: 'ハンガリー語' },
  { code: 'is', nativeName: 'Íslenska', jaName: 'アイスランド語' },
  { code: 'id', nativeName: 'Bahasa Indonesia', jaName: 'インドネシア語', pttLabel: 'Tahan untuk bicara' },
  { code: 'it', nativeName: 'Italiano', jaName: 'イタリア語', pttLabel: 'Tieni premuto per parlare' },
  { code: 'kn', nativeName: 'ಕನ್ನಡ', jaName: 'カンナダ語' },
  { code: 'kk', nativeName: 'Қазақ', jaName: 'カザフ語' },
  { code: 'km', nativeName: 'ខ្មែរ', jaName: 'クメール語' },
  { code: 'lo', nativeName: 'ລາວ', jaName: 'ラオ語' },
  { code: 'lv', nativeName: 'Latviešu', jaName: 'ラトビア語' },
  { code: 'lt', nativeName: 'Lietuvių', jaName: 'リトアニア語' },
  { code: 'mk', nativeName: 'Македонски', jaName: 'マケドニア語' },
  { code: 'ms', nativeName: 'Bahasa Melayu', jaName: 'マレー語' },
  { code: 'ml', nativeName: 'മലയാളം', jaName: 'マラヤーラム語' },
  { code: 'mr', nativeName: 'मराठी', jaName: 'マラーティー語' },
  { code: 'mn', nativeName: 'Монгол', jaName: 'モンゴル語' },
  { code: 'ne', nativeName: 'नेपाली', jaName: 'ネパール語' },
  { code: 'nb', nativeName: 'Norsk', jaName: 'ノルウェー語' },
  { code: 'fa', nativeName: 'فارسی', jaName: 'ペルシャ語' },
  { code: 'pl', nativeName: 'Polski', jaName: 'ポーランド語' },
  { code: 'pt', nativeName: 'Português', jaName: 'ポルトガル語', pttLabel: 'Segure para falar' },
  { code: 'pa', nativeName: 'ਪੰਜਾਬੀ', jaName: 'パンジャーブ語' },
  { code: 'ro', nativeName: 'Română', jaName: 'ルーマニア語' },
  { code: 'ru', nativeName: 'Русский', jaName: 'ロシア語', pttLabel: 'Удерживайте и говорите' },
  { code: 'sr', nativeName: 'Српски', jaName: 'セルビア語' },
  { code: 'si', nativeName: 'සිංහල', jaName: 'シンハラ語' },
  { code: 'sk', nativeName: 'Slovenčina', jaName: 'スロバキア語' },
  { code: 'sl', nativeName: 'Slovenščina', jaName: 'スロベニア語' },
  { code: 'es', nativeName: 'Español', jaName: 'スペイン語', pttLabel: 'Mantén para hablar' },
  { code: 'sw', nativeName: 'Kiswahili', jaName: 'スワヒリ語' },
  { code: 'sv', nativeName: 'Svenska', jaName: 'スウェーデン語' },
  { code: 'ta', nativeName: 'தமிழ்', jaName: 'タミル語' },
  { code: 'te', nativeName: 'తెలుగు', jaName: 'テルグ語' },
  { code: 'tr', nativeName: 'Türkçe', jaName: 'トルコ語' },
  { code: 'uk', nativeName: 'Українська', jaName: 'ウクライナ語' },
  { code: 'ur', nativeName: 'اردو', jaName: 'ウルドゥー語' },
  { code: 'uz', nativeName: "O'zbek", jaName: 'ウズベク語' },
  { code: 'cy', nativeName: 'Cymraeg', jaName: 'ウェールズ語' },
  { code: 'zu', nativeName: 'isiZulu', jaName: 'ズールー語' },
];

export const ALL_LANGUAGES = [...PINNED_LANGUAGES, ...OTHER_LANGUAGES];

export function findLanguage(code) {
  return ALL_LANGUAGES.find((lang) => lang.code === code) || {
    code,
    nativeName: code,
    jaName: code,
    pttLabel: 'Hold to speak',
  };
}

export function getPttLabel(code) {
  const lang = findLanguage(code);
  return lang.pttLabel || 'Hold to speak';
}

/**
 * 自動話者判定モードで返ってきた文字起こしテキストが、
 * 左側・右側のどちらの言語かを文字種から簡易推定する。
 * 判定不能な場合は null を返す。
 */
export function guessLanguageSide(text, leftCode, rightCode) {
  if (!text || !text.trim()) return null;

  const scoreFor = (code) => {
    const base = code.split('-')[0];
    switch (base) {
      case 'ja': {
        const kana = (text.match(/[\u3040-\u309F\u30A0-\u30FF]/g) || []).length;
        const kanji = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
        return kana * 3 + kanji;
      }
      case 'vi': {
        // ベトナム語固有の声調・母音記号を含むラテン文字
        const viChars = (
          text.match(
            /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/gi
          ) || []
        ).length;
        const latin = (text.match(/[a-zA-Z]/g) || []).length;
        return viChars * 4 + (latin > 0 ? 1 : 0);
      }
      case 'zh': {
        const han = (text.match(/[\u4E00-\u9FFF]/g) || []).length;
        const kana = (text.match(/[\u3040-\u309F\u30A0-\u30FF]/g) || []).length;
        return kana > 0 ? 0 : han * 2;
      }
      case 'ko':
        return (text.match(/[\uAC00-\uD7AF\u1100-\u11FF]/g) || []).length * 3;
      case 'th':
        return (text.match(/[\u0E00-\u0E7F]/g) || []).length * 3;
      case 'ar':
      case 'fa':
      case 'ur':
        return (text.match(/[\u0600-\u06FF]/g) || []).length * 3;
      case 'ru':
      case 'uk':
      case 'bg':
      case 'sr':
      case 'be':
      case 'kk':
      case 'mk':
      case 'mn':
        return (text.match(/[\u0400-\u04FF]/g) || []).length * 3;
      case 'he':
        return (text.match(/[\u0590-\u05FF]/g) || []).length * 3;
      case 'hi':
      case 'mr':
      case 'ne':
        return (text.match(/[\u0900-\u097F]/g) || []).length * 3;
      case 'el':
        return (text.match(/[\u0370-\u03FF]/g) || []).length * 3;
      default: {
        // ラテン文字系言語
        const latin = (text.match(/[a-zA-Z]/g) || []).length;
        return latin > 0 ? 1 : 0;
      }
    }
  };

  const leftScore = scoreFor(leftCode);
  const rightScore = scoreFor(rightCode);

  if (leftScore === rightScore) return null;
  return leftScore > rightScore ? 'left' : 'right';
}
