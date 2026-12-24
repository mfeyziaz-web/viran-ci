# طرح Stage D1: اتصال امن Credential Resolver به Runtime

## وضعیت و مبنا

این سند ادامهٔ PR27 است. PR27 primitive خالص `authenticateVlessTcpRequest` را اضافه کرده و CI آن روی SHA نهایی موفق است؛ اما Resolver هنوز از بیرون تزریق می‌شود و به Worker Entry متصل نیست. این PR فقط طرح اجرایی است و هیچ Route یا Secret واقعی ایجاد نمی‌کند.

مبنای بررسی: `src/services/active-credential-resolver.ts`، `src/services/credential-crypto.ts`، `src/index.ts`، `wrangler.jsonc` و قراردادهای موجود در `docs/architecture/active-credential-resolver-contract.fa.md`.

## یافته‌های قطعی

- Resolver به D1، آرایهٔ Lookup Key و تابع `decryptCredential` نیاز دارد.
- `credential-crypto.ts` رمزگشایی AES-256-GCM را پیاده کرده و فقط کلید ثبت‌شده با همان نسخه را می‌پذیرد.
- Lookup از HMAC-SHA256 با Domain Separation استفاده می‌کند و دقیقاً یک کلید `active` می‌خواهد؛ کلیدهای قبلی می‌توانند `verify_only` باشند.
- هیچ parser/runtime binding اختصاصی برای Credential Encryption Keyring یا Credential Lookup Keyring در Worker Entry فعلی دیده نشد.
- `src/index.ts` مسیر VLESS/WebSocket ندارد و `wrangler.jsonc` فقط bindingهای تستی DO/D1 را تعریف می‌کند.
- مستند Resolver تصریح می‌کند Provisioning کلیدهای واقعی، اتصال Secrets، Rotation عملیاتی و جریان صدور Credential هنوز کامل نیست.
- Secretهای واقعی یا نمونهٔ قابل‌استفاده نباید در Git، D1، log، PR body یا Wrangler vars قرار گیرند.

## تصمیم معماری پیشنهادی برای Runtime

دو Keyring مستقل و دو Secret Text مستقل نگهداری شوند؛ کلید رمزگذاری Credential نباید برای Lookup HMAC دوباره استفاده شود:

1. **Credential Encryption Keyring**: آرایه‌ای با فیلدهای دقیق `version`، `secretBase64Url` و `status`؛ مقدار کلید دقیقاً ۳۲ بایت پس از decode؛ یک کلید active و حداکثر هشت نسخه.
2. **Credential Lookup Keyring**: آرایه‌ای با فیلدهای دقیق `version`، `secret` و `status`؛ secret حداقل ۳۲ کاراکتر؛ یک کلید active و نسخه‌های verify_only مجاز.

نام‌های پیشنهادی Secretهای Worker:
- `VIRAN_CREDENTIAL_ENCRYPTION_KEYRING`
- `VIRAN_CREDENTIAL_LOOKUP_KEYRING`

این نام‌ها در این PR صرفاً پیشنهاد قراردادی‌اند؛ هیچ Secret ایجاد یا مقداردهی نمی‌شود. قبل از هر provisioning واقعی باید نام‌ها و سیاست Rotation به‌صورت جداگانه تأیید شوند.

## قرارداد Parser و Runtime Factory

پیاده‌سازی بعدی باید:
- JSON را با سقف اندازه و تعداد کلید محدود parse کند.
- فقط آرایه‌های غیرخالی با کلیدهای object دقیق و بدون فیلد اضافه را بپذیرد.
- نسخه‌ها را مثبت، امن و یکتا بررسی کند.
- دقیقاً یک active key را الزام کند؛ verify_only را فقط برای decrypt/lookup نسخه‌های قدیمی مجاز بداند.
- هیچ Secret، مقدار Keyring، UUID خام یا configText را log یا در خطا منعکس نکند.
- در نبود DB یا هر Keyring نامعتبر، Runtime Resolver را unavailable کند؛ fallback به کلید آزمایشی، دادهٔ حدسی یا cache مجاز نیست.
- با `createCredentialDecryptor` موجود و `resolveActiveCredentialByVlessUserId` ترکیب شود.
- خروجی Auth را فقط به identity حداقلی PR27 محدود نگه دارد؛ configText و customerUserId به Data Plane برنگردند.

Factory باید pure/testable باشد و به‌تنهایی هیچ شبکه، Cloudflare API، D1 write یا DO mutation انجام ندهد.

## مرزهای اعتماد و الزامات تست

- Secretهای Worker فقط در محیط اختصاصی VIRAN و پس از تأیید جداگانه provision می‌شوند؛ هیچ منبع موجود دیگر Cloudflare تغییر نمی‌کند.
- نبود یا خرابی یکی از Keyringها باید fail-closed باشد.
- تست‌ها باید JSON خراب، فیلد اضافه، نسخه تکراری، active صفر/دوگانه، کلید کوتاه/بدطول، بیش از حد مجاز، کلید verify_only، و نسخهٔ Ciphertext ناشناخته را پوشش دهند.
- تست resolver باید credential ناشناس، غیرفعال، منقضی، assignment/Worker نامعتبر، mismatch UUID و شکست رمزگشایی را رد کند.
- تست عدم افشای داده باید ثابت کند خروجی Runtime Auth شامل configText، customerUserId، ciphertext یا کلیدها نیست.
- تست‌ها فقط از کلیدهای تصادفی fixture در محیط محلی استفاده کنند؛ هیچ fixture secret در کد تولیدی یا مستندات نمونهٔ قابل‌کپی قرار نگیرد.

## توالی اجرایی پس از تصویب طرح

1. PR مستقل برای Parserهای سخت‌گیرانه و Runtime Factory خالص، همراه تست‌های واحد.
2. PR مستقل برای اتصال Factory به Worker bindings، بدون افزودن route عمومی و بدون Secret واقعی.
3. بازبینی قرارداد صدور Credential و تضمین اینکه Ciphertext و Lookup Hash با همین نسخه‌بندی تولید می‌شوند.
4. پس از تأیید صریح جداگانه، تصمیم دربارهٔ Provisioning Secretها و تست یکپارچهٔ داخلی.
5. فقط بعد از تکمیل این موارد، مسیر داخلی D1 برای Auth/Admission طراحی شود؛ Route عمومی همچنان خارج از دامنه و نیازمند مجوز جداگانه است.

## خارج از دامنه

- هیچ Secret، D1 database، migration، Durable Object namespace/binding تولیدی، Worker route، webhook، cron یا deployment ساخته/تغییر داده نمی‌شود.
- هیچ اتصال VLESS/WebSocket یا ترافیک مشتری فعال نمی‌شود.
- هیچ کانفیگ یا هویت Cloudflare در خروجی Data Plane افشا نمی‌شود.
- PR27 و این PR ادغام نمی‌شوند؛ همهٔ PRها Draft و باز می‌مانند تا تأیید صریح کاربر.
