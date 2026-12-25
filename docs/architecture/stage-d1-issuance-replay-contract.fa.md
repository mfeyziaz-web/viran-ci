# قرارداد Replay پایدار برای صدور VLESS در Jobهای Commerce

**وضعیت:** طرح معماری پیشنهادی بر پایهٔ PR37؛ هنوز تصمیم اجرایی یا Migration تصویب نشده است.  
**مبنای بررسی:** PR37، SHA `7a91473fde32157fb29b4ea74ce7472f02ac740e`.  
**مرز ایمنی:** این سند هیچ Runtime، Schema، Secret، Binding، Route، Provisioning، Cloudflare Resource یا Deployment را تغییر نمی‌دهد.

## 1. مسئلهٔ اثبات‌شده

Builder در `buildVlessCredentialConfig` برای هر فراخوانی `crypto.randomUUID()` اجرا می‌کند. Issuer در `issueVlessCredential`، Fingerprint را از Subscription، Assignment، Worker، UUID و متن کامل کانفیگ می‌سازد و برای هر Idempotency Key فقط همان درخواست دقیق را می‌پذیرد.

در نتیجه:
- Retry پس از Crash بین Builder و Issuer می‌تواند UUID و Config تازه بسازد؛ Issuer آن را با همان Job Idempotency Key به‌درستی `idempotency_conflict` رد می‌کند.
- دو Runner هم‌زمان می‌توانند دو UUID متفاوت بسازند؛ فقط یکی برنده می‌شود و دیگری باید نتیجهٔ برنده را بازیابی کند، نه اینکه درخواست متفاوت را دوباره صادر کند.
- موفقیت Issuer همراه با timeout/قطع ارتباط نیز باید با همان درخواست دقیق قابل Reconcile باشد.
- PR37 فقط مسیر بار اول Builder → Issuer → Resolver را با SQLite واقعی آزموده و این حالت‌های Retry را پوشش نمی‌دهد.

**قاعدهٔ لازم:** UUID و Config باید پیش از اولین فراخوانی Issuer به یک Intent پایدار و قابل‌بازیابی تبدیل شوند. هر Retry باید همان بایت‌های درخواست را به Issuer بدهد.

## 2. گزینه‌های ارزیابی‌شده

### گزینه A — UUID مشتق‌شده از Job

UUID با HMAC و کلید مخفی از شناسهٔ Job/Assignment مشتق شود.

مزیت: بدون ذخیرهٔ Intent، Retry خروجی یکسان می‌سازد.  
ریسک‌ها: یک کلید مشتق‌سازی جدید و چرخهٔ Rotation لازم می‌شود؛ خروجی به هویت/نسخهٔ دقیق Assignment و Endpoint گره می‌خورد؛ تغییر کلید می‌تواند بازیابی Job قدیمی را بشکند؛ قرارداد UUID دیگر تصادفی مستقل نیست و جداسازی کاربردهای کلید باید دقیق باشد.

این گزینه فعلاً انتخاب نمی‌شود؛ مگر آنکه مزیت عملیاتی آن با آزمون و مدل Rotation ثابت شود.

### گزینه B — Intent پایدار و رمزگذاری‌شده در D1

پس از ساخت اولیهٔ UUID و Config، یک رکورد Intent با کلید یکتای Job/مرحله در D1 ذخیره شود. Payload شامل UUID و متن کامل Config باشد و پیش از ذخیره با AES-256-GCM و کلید مستقل از D1 رمز شود.

مزیت: Retry دقیقاً همان UUID/Config را بازیابی می‌کند؛ کلید مشتق‌سازی UUID لازم نیست؛ تغییر کد Builder یا Endpoint Metadata در Retry درخواست قبلی را عوض نمی‌کند؛ رقابت دو Runner از طریق رکورد یکتا و Read-back حل می‌شود.

هزینه: یک جدول additive، یک کلید رمزگذاری Intent در Secret، parser/keyring سخت‌گیرانه، تست Rotation و نگهداری/پاک‌سازی امن رکوردها لازم است.

**پیشنهاد:** گزینه B؛ زیرا قصد صدور را به‌صورت صریح و قابل Reconcile ثبت می‌کند و از وابستگی Retry به رفتار تولید UUID یا وضعیت متغیر Endpoint جلوگیری می‌کند.

## 3. قرارداد پیشنهادی Intent

یک جدول جدید مانند `commerce_credential_issuance_intents` با حداقل این مشخصات بررسی شود:

- `id`: شناسهٔ پایدار Intent؛
- `job_id`: یکتا برای مرحلهٔ صدور اولیهٔ همان Job؛
- `subscription_id`, `assignment_id`, `worker_id`: هویت ثابت و غیرقابل‌تغییر؛
- `endpoint_revision`: نسخهٔ Endpoint که Config برای آن ساخته شده؛
- `payload_ciphertext`, `key_version`: فقط متن رمز‌شدهٔ Payload و نسخهٔ کلید؛
- `status`: وضعیت‌های محدود و انتقال‌های مجاز؛
- `credential_id`: nullable، فقط پس از اثبات نتیجهٔ Issuer؛
- `created_at`, `updated_at`, `issued_at`: زمان‌های ممیزی.

Payload رمز‌شده حداقل شامل `credentialUserId` و `configText` است. UUID یا Config نباید به‌صورت plaintext در D1، Outbox، Job، Log، telemetry یا خطا ذخیره شود.

قید یکتایی روی `job_id` مانع دو Intent مستقل برای یک مرحله می‌شود. هویت Subscription/Assignment/Worker/Endpoint پس از درج immutable است. اگر Retry هویت متفاوتی مشاهده کرد، باید fail-closed شود؛ رکورد قبلی نباید بازنویسی شود.

## 4. رمزگذاری Intent

- کلید مستقل از کلیدهای Credential و Lookup لازم است؛ نام پیشنهادی Secret فقط برای طراحی: `VIRAN_PROVISIONING_INTENT_KEYRING`.
- کلیدها خارج از D1 نگهداری شوند؛ در D1 فقط ciphertext و key version ثبت شود.
- AES-256-GCM با IV تصادفی و AAD دامنه‌دار شامل Intent ID، Job ID، Subscription ID، Assignment ID، Worker ID، Endpoint Revision و Key Version.
- parser باید ورودی دقیق، اندازهٔ محدود، نسخه‌های یکتا و دقیقاً یک کلید active را الزام کند؛ کلیدهای قدیمی فقط برای decrypt/replay به حالت verify-only باقی بمانند.
- کلید Intent نباید برای Credential encryption، Lookup HMAC یا UUID derivation استفاده شود.
- هیچ fallback به plaintext یا کلید پیش‌فرض وجود نداشته باشد. نبودن/خرابی Keyring یعنی صدور و Retry متوقف شوند، نه اینکه Intent تازه ساخته شود.

این نام و قرارداد صرفاً پیشنهادند؛ هیچ Secret واقعی ساخته نشده است.

## 5. الگوریتم آماده‌سازی و رقابت

1. Runner با Lease معتبر Job را Claim می‌کند و Assignment/Endpoint مورداعتماد و Health-checked را تثبیت می‌کند.
2. اگر Intent موجود است، هویت ثابت آن بررسی و Payload با کلید نسخه‌دار decrypt می‌شود.
3. اگر Intent وجود ندارد، Builder یک UUID/Config می‌سازد؛ همان Payload فوراً رمز و با `INSERT` دارای قید یکتا برای Job ذخیره می‌شود.
4. پس از درج موفق یا خطای Unique/نتیجهٔ مبهم، Runner باید رکورد برنده را از D1 بخواند؛ خروجی محلی Builder در صورت برنده‌نشدن کنار گذاشته شود.
5. Runner هویت و AAD را بررسی و Payload رکورد برنده را decrypt می‌کند. هر mismatch یا شکست decrypt، خطای قطعی fail-closed است.
6. فقط Config بازیابی‌شده از Intent به `issueVlessCredential` داده می‌شود؛ Idempotency Key نیز باید ثابت و وابسته به همان Job و همان مرحله باشد.
7. اگر Issuer timeout داد، Runner همان Intent و همان ورودی را دوباره استفاده می‌کند. Issuer یا `already_issued` می‌دهد یا نتیجهٔ قابل‌Reconcile دیگری؛ درخواست تازه ساخته نمی‌شود.
8. پس از نتیجهٔ موفق، شناسهٔ Credential در Intent ثبت و با Resolver مالکیت‌محور دوباره تأیید می‌شود.
9. Job فقط پس از تمام شرط‌های Completion فعلی تکمیل می‌شود. Telegram delivery بعداً از Resolver انجام می‌شود؛ متن کانفیگ در Outbox قرار نمی‌گیرد.

## 6. Idempotency و Assignment تغییرکرده

کلید فعلی Job در Migration 0053 برای همان Job ثابت است. Issuer ابتدا همان Idempotency Key را جست‌وجو می‌کند و Fingerprint متفاوت را رد می‌کند. بنابراین استفاده از همان کلید برای Assignment جدید/Failover، پس از صدور قبلی، مجاز نیست.

این طرح فقط صدور اولیه برای یک Assignment ثابت را پوشش می‌دهد. Failover و Rotation باید قرارداد جداگانه‌ای داشته باشند: مرحله/نسل صدور جدید با Idempotency Key مجزا، Intent جدید و سیاست صریح برای Credential قبلی. تغییر Assignment در Intent موجود هرگز مجاز نیست.

## 7. سناریوهای تست الزامی پیش از اتصال Job Runner

- دو Runner هم‌زمان دو UUID بسازند؛ فقط یک Intent ثبت شود و هر دو همان Intent برنده را بازیابی کنند.
- Crash پس از ساخت Builder و پیش از Insert: Retry بتواند Intent را بسازد.
- Crash/timeout پس از Insert و پیش از پاسخ: Retry همان ciphertext/UUID/Config را بخواند.
- Crash پس از Issuer موفق و پیش از ثبت `credential_id`: Retry همان درخواست را بفرستد و `already_issued` بگیرد.
- Crash پس از ثبت Credential و پیش از تکمیل Job: همان Credential و Resolver result بازیابی شود.
- Intent با Job/Subscription/Assignment/Worker متفاوت رد شود.
- ciphertext دستکاری‌شده، AAD اشتباه، کلید گمشده، نسخهٔ ناشناخته و JSON نامعتبر fail-closed شوند.
- Rotation کلید، replay Intentهای قدیمی را با کلید verify-only ممکن کند.
- دو درخواست با Job یکسان و Assignment متفاوت نتوانند Intent یا Credential دوم بسازند.
- هیچ UUID/Config plaintext در جدول‌ها، Logها، Outbox یا error codeها ظاهر نشود.
- تست‌ها روی Migration chain واقعی Worker/SQLite اجرا شوند؛ تست واحد Mock کافی نیست.

## 8. گیت‌های پیش از پیاده‌سازی

پیش از اتصال این قرارداد به Job Runner باید:
1. طراحی DDL و Triggerها با Migrationهای فعلی و سیاست نگهداری داده بررسی شود؛
2. اندازه و چرخهٔ عمر ciphertext و شرایط پاک‌سازی پس از صدور/تحویل تعیین شود؛
3. مدل Keyring و Rotation با کلیدهای verify-only آزموده شود؛
4. قرارداد Endpoint provenance/health و عدم تغییر Revision در طول صدور اثبات شود؛
5. Integration Test تمام نقاط Crash/Retry/Concurrency را پوشش دهد.

این سند مجوز ایجاد Migration یا Secret، اتصال Provider، ساخت Assignment، فعال‌سازی Subscription، ارسال Telegram، افزودن Route/Relay، تغییر Cloudflare یا Deploy نیست.
