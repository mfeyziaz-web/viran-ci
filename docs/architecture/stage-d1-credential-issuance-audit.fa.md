# ممیزی Stage D1: قرارداد صدور Credential و سازگاری با Resolver

**وضعیت:** ممیزی معماری؛ بدون تغییر Runtime یا Schema.  
**مبنای بررسی:** شاخهٔ ترکیب احراز هویت Stage D1 پس از PR32.  
**مرز ایمنی:** این سند مجوز ساخت Secret، Migration، Route، Provisioning واقعی یا فعال‌سازی ترافیک نیست.

## 1. نتیجهٔ اصلی

زنجیرهٔ فعلی برای دریافت سفارش و آماده‌سازی کار Provisioning وجود دارد، اما صدور Credential قابل‌استفاده برای Resolver هنوز به آن متصل نشده است.

- `commerce-provisioning-intake.ts` رویداد پرداخت را به Subscription با وضعیت `pending_provision` و Job پایدار تبدیل می‌کند. این مرحله صریحاً Worker allocation و Credential issuance انجام نمی‌دهد.
- `commerce-provisioning-job-runner.ts` فقط Job را claim/retry/complete می‌کند. تکمیل Job را به وجود Subscription فعال، Assignment فعال و Credential فعال متصل به همان Assignment مشروط می‌کند؛ خودش هیچ‌کدام را ایجاد نمی‌کند.
- `active-credential-resolver.ts` فقط Credential قابل‌بازیابی را می‌پذیرد که Ciphertext، نسخهٔ کلید، Assignment/Worker و Lookup HMAC معتبر داشته باشد و Subscription، Assignment، Worker، Account و کاربر در لحظهٔ درخواست فعال باشند.
- `credential-crypto.ts` رمزگذاری AES-256-GCM را با AAD شامل `credentialId`، `credentialVersion` و `keyVersion` فراهم می‌کند؛ اما این سرویس به‌تنهایی مسیر صدور یا ثبت D1 نیست.
- قرارداد Resolver تصریح می‌کند جریان صدور Credential و درج Lookup Hash هنوز به Resolver متصل نشده است.

بنابراین PR32 فقط احراز هویت را به Resolver متصل کرده؛ این به معنی وجود Credential صادرشده یا مسیر VLESS آمادهٔ اجرا نیست.

## 2. قرارداد داده‌ای که صادرکننده باید برآورده کند

برای هر Credential باید تمام موارد زیر در یک چرخهٔ صدور قابل‌ممیزی ساخته شوند:

1. شناسهٔ Credential پایدار و یکتا، نسخهٔ مثبت Credential و UUID تصادفی VLESS.
2. اتصال تغییرناپذیر Credential به Subscription، Assignment فعال و Worker همان Assignment.
3. متن کانفیگ VLESS که با `service_url` و `vless_endpoint_metadata_json` معتبر همان Worker تطبیق داشته باشد.
4. پاکت plaintext با schema دقیق نسخهٔ ۱ شامل `schemaVersion`، `credentialUserId` و `configText`؛ حداکثر ۱۶ KiB.
5. Ciphertext تولیدشده با AES-256-GCM و کلید فعال؛ ذخیرهٔ `credential_key_version` باید دقیقاً با نسخهٔ کلید استفاده‌شده برابر باشد.
6. AAD رمزگذاری باید با همان `credentialId` و `credentialVersion` ذخیره‌شده در D1 ساخته شده باشد؛ تغییر هرکدام باید رمزگشایی را ناممکن کند.
7. Lookup HMAC-SHA256 از UUID نرمال‌شده با Domain Separation ثابت `VIRAN\\0CREDENTIAL_LOOKUP\\0v1\\0`؛ فقط Digest ذخیره شود، نه UUID خام.
8. Lookup Hash باید با نسخهٔ کلید فعال Lookup ذخیره شود؛ نسخه‌های قبلی فقط برای اعتبارسنجی رکوردهای قدیمی و در دورهٔ Rotation باقی بمانند.
9. هیچ Secret، UUID خام، متن کانفیگ یا Ciphertext نباید در Log، Outbox عمومی، خطای قابل‌نمایش یا دادهٔ مشتری غیرمجاز قرار گیرد.

Resolver هنگام ورود VLESS علاوه بر جست‌وجوی HMAC، Ciphertext را رمزگشایی می‌کند، UUID داخل پاکت را با Hashهای ذخیره‌شده تطبیق می‌دهد و کانفیگ را دوباره با Endpoint Metadata تطبیق می‌دهد. صادرکننده باید دقیقاً همین قرارداد را تولید کند؛ قرارداد موازی یا فرمت ساده‌تر مجاز نیست.

## 3. ترتیب امن صدور و فعال‌سازی

ترتیب پیشنهادی برای پیاده‌سازی بعدی:

1. Job با Lease و Lock Token معتبر claim شود.
2. پروفایل Resource Demand ذخیره‌شده در Order Item خوانده شود؛ از پروفایل فعال روز یا حدس بر اساس GB/مدت استفاده نشود.
3. Worker/Account و ظرفیت معتبر ارزیابی و Reservation به‌صورت اتمیک ثبت شود؛ ظرفیت نامعلوم یا `operational_limit = NULL` باید تخصیص جدید را متوقف کند.
4. Provider اجرایی، Worker را Provision کند و نتیجهٔ واقعی را با شناسهٔ عملیات و Idempotency ثبت کند.
5. Endpoint Metadata فقط از نتیجهٔ مسیر Provisioning مورداعتماد استخراج و ثبت شود؛ JSON معتبر به‌تنهایی اثبات نمی‌کند Route واقعاً نصب یا قابل‌دسترسی است.
6. Assignment و شناسه/نسخهٔ Credential تعیین شوند؛ UUID و کانفیگ فقط برای همان Endpoint ساخته شوند.
7. Ciphertext و Lookup HMAC با Keyringهای مستقل محاسبه شوند.
8. Credential و Lookup Hash و تغییر وضعیت‌های لازم در D1 batch اتمیک ثبت شوند؛ Credential نباید پیش از Assignment معتبر یا برای Assignment دیگری فعال شود.
9. Health/Service verification و کنترل نهایی Assignment و Credential انجام شود.
10. Subscription فقط پس از موفقیت تمام شروط فعال شود و `starts_at` و `expires_at` از همان لحظه تعیین شوند.
11. Job فقط با شرط‌های فعلی `completeCommerceProvisioningJob` تکمیل شود.
12. ارسال کانفیگ به Telegram پس از ثبت موفق و با کنترل مالکیت انجام شود؛ متن کانفیگ نباید وارد Outbox عمومی یا لاگ شود.

اگر Provider یا D1 نتیجه‌ای مبهم برگرداند، Job نباید با شناسهٔ جدید و اثر تکراری ادامه یابد. وضعیت باید با همان Idempotency Key و شناسهٔ عملیات قبلی خوانده و Reconcile شود. شکست قطعی باید Reservation و Assignment را طبق قراردادهای مستقل و قابل‌اثبات جبران کند؛ ابهام نباید به آزادسازی حدسی ظرفیت یا فعال‌سازی Subscription منجر شود.

## 4. الزامات آزمون صادرکننده

پیش از اتصال Route داخلی، تست‌های محلی D1/SQLite باید حداقل این موارد را ثابت کنند:

- صدور موفق یک Credential با Ciphertext و Lookup Hash سازگار با Resolver.
- بازیابی UUID از Hash و رمزگشایی Ciphertext با همان شناسه و نسخه‌ها.
- شکست رمزگشایی با تغییر Credential ID، Credential Version، Key Version یا Ciphertext.
- رد UUID خام ذخیره‌شده، Hash ساده، Domain Separation نادرست و Lookup Key ناموجود.
- رد Credential فاقد Assignment/Worker، متعلق به Assignment دیگر، یا متصل به Worker/Account غیرفعال.
- رد کانفیگ ناسازگار با Service URL یا Endpoint Metadata و رد Metadata فاقد منشأ Provisioning مورداعتماد.
- رد Subscription پیش از شروع، منقضی، لغوشده یا غیر فعال.
- یکتایی UUID Lookup در سطح هر Key Version و جلوگیری از اتصال یک Hash به دو Credential.
- retry با همان Job/Idempotency Key بدون ساخت Credential، Assignment یا Reservation تکراری.
- توقف امن در crash/timeout میان Provisioning Provider، ثبت Assignment، تولید Ciphertext، ثبت Credential و فعال‌سازی Subscription.
- عدم افشای UUID، configText، ciphertext یا کلیدها در پاسخ خطا، Log، Outbox و خروجی Data Plane.
- اثبات اینکه Job با Credential متعلق به Assignment دیگری completed نمی‌شود.

تست‌های واحد رمزنگاری یا Mock به‌تنهایی کافی نیستند؛ مسیر D1 باید با SQLite migration chain و قیدهای واقعی Schema آزمایش شود. این تست‌ها همچنان تست محلی‌اند و اثبات Production D1 یا دسترسی‌پذیری Worker نیستند.

## 5. موارد مسدودکننده و خارج از دامنه

تا زمان تکمیل و بازبینی مستقل موارد زیر، Route داخلی VLESS نباید ساخته یا فعال شود:

- پیاده‌سازی Provider اجرایی و مسیر Provisioning واقعی؛
- قرارداد و پیاده‌سازی واحد صدور Credential، Ciphertext و Lookup Hash؛
- تولید معتبر و مورداعتماد Endpoint Metadata؛
- تراکنش اتمیک Assignment + Credential + Lookup Hash و Reconciliation آن؛
- تست یکپارچهٔ صادرکننده و Resolver روی Schema واقعی؛
- سیاست عملیاتی Rotation و Provisioning امن دو Secret مستقل.

این ممیزی هیچ‌یک از موارد زیر را ایجاد یا تغییر نمی‌دهد: Secret، Binding واقعی، Migration، Worker، Durable Object Namespace، Route، WebSocket/TCP Relay، Webhook، Cron، Cloudflare resource یا Deployment. هیچ ترافیک مشتری فعال نمی‌شود. همهٔ PRها Draft و باز باقی می‌مانند تا تأیید صریح جداگانه.
