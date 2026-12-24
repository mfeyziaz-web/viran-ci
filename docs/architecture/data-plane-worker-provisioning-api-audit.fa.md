# ممیزی API استقرار Data Plane روی Cloudflare Workers

تاریخ: 2026-12-09  
شاخه: `develop`  
HEAD مبنا: `6b6f314ce37a20a81d4b74eef750f87926ac0a86`

## هدف و دامنه

بررسی مسیر رسمی ایجاد Worker مستقل در هر Cloudflare Account، بارگذاری نسخه VLESS/WS، انتشار کنترل‌شده و فعال‌سازی endpoint؛ بدون استفاده از منابع قبلی حساب‌ها و بدون انجام هیچ عملیات Remote.

## نتیجه

برای مدل فعلی VIRAN که در هر Cloudflare Account یک Worker مدیریت‌شده مستقل دارد، **Workers API معمولی کافی است**؛ در این مرحله نیازی به Workers for Platforms Dispatch نیست. Dispatch زمانی ارزش دارد که چندین Worker متعلق به مشتریان مختلف در یک Account مرکزی اجرا شوند، که با مدل انتخاب‌شده فعلی یکی نیست.

Cloudflare API مسیرهای لازم برای ساخت Worker، بارگذاری نسخه، ساخت Deployment و فعال‌کردن workers.dev را ارائه می‌دهد. بااین‌حال هنوز Provider اجرایی، مدیریت رمزنگاری‌شده API Tokenها و آزمون واقعی endpoint وجود ندارد. بنابراین هیچ کانفیگ قابل استفاده‌ای از این ممیزی نتیجه نمی‌شود.

## مسیر API تأییدشده از OpenAPI

### 1. ساخت Worker

`POST /accounts/{account_id}/workers/workers`

- نام Worker باید با الگوی Cloudflare سازگار باشد؛ نام پیشنهادی باید پایدار و مخصوص VIRAN باشد.
- در زمان ساخت، `subdomain.enabled=false` نگه داشته شود تا endpoint عمومی پیش از آماده‌شدن Data Plane فعال نشود.
- تنظیمات Observability و Logpush فقط در صورت نیاز و با بررسی هزینه/سهمیه فعال شوند؛ پیش‌فرض این طرح خاموش است.
- مجوز پذیرفته‌شده در OpenAPI: `Workers Admin` یا `Workers Scripts Write`.

### 2. بارگذاری نسخه

`POST /accounts/{account_id}/workers/workers/{worker_id}/versions`

- نسخه به‌صورت JSON شامل `main_module`، `modules`، `compatibility_date` و تنظیمات مجاز ارسال می‌شود.
- هر Module شامل نام، Content-Type و محتوای Base64 است.
- در مرحله آماده‌سازی، نسخه نباید هم‌زمان Deploy شود؛ ایجاد Version و انتشار Deployment باید دو عملیات مستقل بمانند.
- مجوزهای OpenAPI شامل `Workers Scripts Write`، `Workers Admin` یا `Workers Editor` و معادل‌های Individual Worker است.

### 3. انتشار نسخه

`POST /accounts/{account_id}/workers/scripts/{script_name}/deployments`

- بدنه Deployment نسخه‌ها را با `version_id` و درصد ترافیک مشخص می‌کند؛ مجموع درصدها باید 100 باشد.
- برای انتشار اولیه، تنها نسخه تأییدشده باید 100% ترافیک بگیرد.
- پارامتر `force` برای دورزدن کنترل‌های Cloudflare نباید در جریان عادی استفاده شود.
- مجوزهای پذیرفته‌شده شامل `Workers Editor` یا `Workers Scripts Write` و سطح Admin متناظر است.

### 4. فعال‌کردن workers.dev

`POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain`

بدنه:
- `enabled: true`
- `previews_enabled: false`

این endpoint مستقل از Zone Route است و مجوزهای Workers Script/Editor یا Admin می‌پذیرد. در نتیجه برای این مسیر به Zone Workers Routes Write نیاز نیست؛ اما Custom Domain یا Worker Route روی Zone به مجوز جداگانه `Workers Routes Write` نیاز دارد.

### جایگزین قدیمی‌تر

`PUT /accounts/{account_id}/workers/scripts/{script_name}` با `multipart/form-data` نیز Worker module را بارگذاری می‌کند، اما این API به‌صورت ضمنی Version و Deployment می‌سازد. برای کنترل مرحله‌ای، API جداگانه Version/Deployment ترجیح دارد.

## نکته مهم درباره workers.dev و ترافیک VPN

Cloudflare برای محیط Production استفاده از Route یا Custom Domain را نسبت به `workers.dev` توصیه می‌کند؛ `workers.dev` بیشتر برای پروژه‌های شخصی و Hobby معرفی شده است.

همچنین Browser Integrity Check روی دامنه مدیریت‌شده `workers.dev` قابل خاموش‌کردن از Zone کاربر نیست. Cloudflare مستند کرده که برخی User-Agentهای پیش‌فرض کلاینت‌های خودکار ممکن است قبل از اجرای Worker با خطای 1010 رد شوند.

این موضوع برای کلاینت‌های VLESS/WebSocket یک ریسک واقعی است:
- هنوز اثبات نشده که همه کلاینت‌های هدف VIRAN از BIC عبور می‌کنند.
- نباید فرض کنیم تمام کلاینت‌ها امکان تنظیم User-Agent دلخواه دارند.
- تا آزمون از کلاینت‌های واقعی و چند شبکه انجام نشود، workers.dev را نباید endpoint تولیدی تضمین‌شده دانست.
- Custom Domain می‌تواند راه‌حل جایگزین باشد، اما نیازمند دامنه و Zone در حساب مربوطه است و با شرط «کاملاً رایگان» فقط وقتی سازگار است که کاربر از قبل دامنه قابل استفاده داشته باشد.

## مدل امنیتی چندحسابی

هر Worker در حساب خودش ایجاد می‌شود؛ بنابراین Control Plane برای هر Account به Credential API همان Account نیاز دارد.

قواعد:
1. فقط API Token با کمترین مجوز لازم پذیرفته شود؛ Global API Key یا حساب کاربری/رمز عبور Cloudflare استفاده نشود.
2. برای ایجاد و مدیریت Worker در مدل انتخاب‌شده، دسترسی Workers در سطح Account لازم است؛ ساخت Worker جدید به مجوز Product-level Admin یا Workers Scripts Write مطابق endpoint نیاز دارد.
3. اگر فقط Worker موجود Deploy شود، Editor کافی است؛ تغییر Route یا Custom Domain روی Zone مجوز Zone جداگانه می‌خواهد.
4. API Token هر Account نباید در متن ساده D1، Log، Outbox یا پیام Telegram ذخیره شود.
5. Migration 0001 فیلدهای `api_token_ciphertext` و `token_key_version` را دارد؛ اما در کد فعلی Provisioning، رمزگشایی/Rotation واقعی Token و فراخوانی Workers API پیدا نشد.
6. کلید رمزگذاری Token باید در Secret امن Control Plane نگهداری شود؛ مقدار Token به هیچ Worker Data Plane تحویل داده نشود.
7. همه عملیات API باید با account_id و Worker name مشخص انجام شود؛ هیچ Worker یا منبع موجود خارج از دامنه VIRAN نباید تغییر کند.
8. Retry باید با Operation ID و idempotency داخلی کنترل شود؛ پاسخ نامشخص API نباید باعث ساخت Worker تکراری شود.

## ثبت Endpoint Metadata

پس از Provisioning موفق، Provider باید metadata را از تنظیمات واقعی Deployment استخراج کند، نه از ورودی مشتری یا فرض ثابت.

- `publicBaseUrl` باید از URL برگشتی Cloudflare و تنظیمات فعال‌شده workers.dev یا Custom Domain گرفته شود.
- `webSocketPath` باید از تنظیمات و Route واقعاً نصب‌شده در نسخه Data Plane گرفته شود.
- `endpointRevision` باید به نسخه Deployment و تنظیمات Endpoint متصل باشد.
- `tlsServerName` و `webSocketHost` فقط وقتی ثبت شوند که پیاده‌سازی واقعاً به مقادیر مستقل نیاز داشته باشد.
- ثبت metadata در D1 باید پس از اثبات موفقیت عملیات API و بررسی Health انجام شود.
- مقدار JSON در D1 به‌تنهایی اثبات اصالت Provisioner نیست؛ مرز اعتماد باید در سرویس Provisioning و کنترل دسترسی D1 برقرار شود.

## مراحل پیشنهادی Provider

1. قرارداد Account Credential و رمزنگاری/رمزگشایی Token را تکمیل کن.
2. Worker name پایدار و مالکیت VIRAN را تعریف کن.
3. Cloudflare API client را با تست mock برای ساخت Worker، بارگذاری Version، انتشار Deployment و فعال/غیرفعال‌کردن subdomain بساز.
4. عملیات را idempotent و قابل بازیابی کن؛ خطای بین ایجاد Worker و فعال‌سازی endpoint باید قابل reconciliation باشد.
5. پس از تأیید جداگانه کاربر برای یک آزمون Remote کنترل‌شده، فقط یک Worker آزمایشی در یک Account تازه/مجاز ایجاد و endpoint را از چند کلاینت واقعی آزمایش کن.
6. اگر workers.dev با BIC یا رفتار کلاینت‌ها ناسازگار بود، پیش از ساخت انبوه درباره Custom Domain تصمیم بگیر.
7. فقط پس از اثبات Endpoint، metadata را ثبت کن؛ سپس Builder را بساز.

## وضعیت فعلی

- APIها و مجوزهای لازم از OpenAPI رسمی Cloudflare بررسی شدند.
- هیچ API Call تغییردهنده، Worker، Route، Subdomain، Secret، Binding یا D1 Remote ساخته/تغییر داده نشده است.
- هیچ Deploy یا آزمون Edge واقعی انجام نشده است.
- Provider، مدیریت Token و Data Plane اجرایی هنوز پیاده نشده‌اند.

## منابع رسمی Cloudflare

- Workers API: https://developers.cloudflare.com/api/resources/workers/
- Upload Worker: https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/
- Create Worker: https://developers.cloudflare.com/api/workers/methods/create/
- Create Worker Version: https://developers.cloudflare.com/api/workers/versions/methods/create/
- Workers roles and permissions: https://developers.cloudflare.com/workers/authorization/workers/
- workers.dev: https://developers.cloudflare.com/workers/configuration/routing/workers-dev/


## رمزنگاری API Token حساب‌ها — گام مقدماتی Provider

فایل `src/services/cloudflare-account-token-crypto.ts` اضافه شد. این ماژول:
- Token را با AES-256-GCM و IV تصادفی رمز می‌کند؛
- `accountId` داخلی VIRAN و `keyVersion` را در AAD قرار می‌دهد تا جابه‌جایی Ciphertext میان حساب‌ها نامعتبر شود؛
- فقط یک کلید active برای رمزگذاری و کلیدهای verify_only برای رمزگشایی نسخه‌های قدیمی می‌پذیرد؛
- در نبود نسخه کلید، دست‌کاری Ciphertext یا mismatch حساب، fail-closed مقدار null برمی‌گرداند؛
- Token خالی، دارای فاصله ابتدا/انتها، control character یا بزرگ‌تر از 16 KiB را رد می‌کند.

این ماژول با ستون‌های موجود `cloudflare_accounts.api_token_ciphertext` و `token_key_version` سازگار طراحی شده است؛ اما هنوز به D1، مسیر افزودن Account، API Client یا Worker Provider متصل نشده است.

**مدیریت کلید واقعی هنوز حل نشده:** ماژول فقط Keyring را به‌عنوان ورودی دریافت می‌کند. محل نهایی نگهداری و Provisioning Secret اصلی، فرمت پیکربندی Keyring، Rotation عملیاتی و بازیابی پس از از دست‌رفتن کلید هنوز باید طراحی شوند. هیچ API Token واقعی وارد مخزن یا Secret نشده است.

Worker Runtime CI در اجرای `48341583132` موفق شد: 31 فایل و 516 تست، Typecheck و Deploy Guard. این فقط آزمون الگوریتم رمزنگاری با کلیدهای تست است، نه آزمون Token واقعی Cloudflare یا API Remote.


## بررسی دسترسی Token به Workers API

ماژول `src/services/cloudflare-workers-api.ts` اضافه شد. تابع `verifyCloudflareWorkersAccountAccess` فقط درخواست GET به فهرست Workerهای همان Account می‌فرستد و هیچ Resourceای ایجاد یا تغییر نمی‌دهد.

- پاسخ موفق با `result` آرایه‌ای حتی اگر خالی باشد معتبر است؛ بنابراین حسابی که هنوز Worker ندارد قابل تأیید است.
- 401، 403، 404، 429، خطای شبکه و پاسخ نامعتبر به کدهای عمومی و بدون جزئیات حساس تبدیل می‌شوند.
- Token در Header احراز هویت استفاده می‌شود و در خروجی خطا، Log یا Result برگردانده نمی‌شود.
- Account ID باید 32 رقم hex باشد.
- API client فقط یک تابع verifier است؛ هنوز به ثبت حساب در D1 یا Provision Worker متصل نشده است.

CI شماره `48342111350` موفق شد: 32 فایل و 525 تست، Typecheck و Deploy Guard. تمام تست‌های API client با fetch mock انجام شده‌اند؛ هیچ درخواست Remote واقعی به Cloudflare ارسال نشده است.


## ثبت امن Cloudflare Account در Control Plane

دو جزء داخلی اضافه شدند:

- `src/services/cloudflare-account-registration.ts`
  - ورودی label، Cloudflare Account ID، API Token و زمان درخواست را اعتبارسنجی می‌کند.
  - قبل از درج، با verifier فقط-خواندنی Workers API دسترسی Token به همان Account را می‌سنجد.
  - Token را با AES-GCM و AAD متصل به شناسه داخلی Account رمز می‌کند و سپس در `api_token_ciphertext` و `token_key_version` ذخیره می‌کند.
  - Duplicate Account ID یا label را رد می‌کند؛ Token خام را در خروجی برنمی‌گرداند.
  - فقط پس از موفقیت verification و encryption، حساب را active درج می‌کند.
- `decryptRegisteredCloudflareAccountToken`
  - Token را فقط برای حساب active و با همان key version بازیابی می‌کند؛ مقدار plaintext فقط به فراخواننده داخلی برمی‌گردد.

تست Worker Runtime CI شماره `48342643807` موفق شد: 33 فایل و 530 تست، Typecheck و Deploy Guard. تست‌های ثبت حساب از D1 تستی و verifier mock استفاده می‌کنند؛ هیچ Token واقعی یا درخواست تغییردهنده Cloudflare استفاده نشده است.

### محدودیت‌های مهم

- سرویس ثبت هنوز به Telegram/Admin Handler متصل نیست.
- هیچ API Token واقعی وارد D1 یا Cloudflare Secret نشده است.
- Keyring فقط به‌صورت dependency به سرویس تزریق می‌شود؛ محل Secret و فرآیند Provisioning/Rotation آن هنوز پیاده نشده است.
- هیچ Worker ساخته، Version آپلود، Deployment منتشر یا workers.dev فعال نشده است.
- سرویس Rotation Token و مسیر بازیابی در صورت تعویض/ابطال Token هنوز جداگانه طراحی نشده‌اند.


### اصلاح ثبت حساب

شناسه Cloudflare Account پیش از lookup و فراخوانی API به lowercase نرمال می‌شود تا شناسه یکسان با حروف بزرگ/کوچک به‌عنوان دو حساب متفاوت دیده نشود. تست duplicate با Account ID uppercase نیز اضافه شد. CI شماره `48343138572` موفق شد: 33 فایل و 530 تست، Typecheck و Deploy Guard.


### قرارداد Keyring

تابع `parseCloudflareAccountTokenKeyringJson` نیز اضافه شد تا Secret محافظت‌شده Control Plane به‌صورت JSON نسخه‌دار و سخت‌گیرانه parse شود:
- حداکثر 8 کلید و حداکثر 32 KiB؛
- دقیقاً یک کلید active؛
- نسخه‌ها یکتا و مثبت؛
- کلیدها دقیقاً 32 بایت Base64URL؛
- فقط فیلدهای `version`، `secretBase64Url` و `status` مجازند.

CI شماره `48343674827` موفق شد: 33 فایل و 532 تست، Typecheck و Deploy Guard. هنوز هیچ Secret واقعی تعریف یا Provision نشده است.


## اصلاح ممیزی: تفکیک Worker Resource از Script API

در بررسی مستقیم OpenAPI رسمی Cloudflare، تفاوت مهمی بین دو مسیر مشخص شد و این بخش جایگزین هر برداشت قبلی از GET اسکریپت به‌عنوان اطلاعات Worker است:

### دریافت مشخصات Worker

مسیر صحیح:

`GET /accounts/{account_id}/workers/workers/{worker_id}`

- این endpoint مشخصات Resource را برمی‌گرداند: `id` شناسه immutable، `name` نام Worker، `created_on`، `updated_on`، `deployed_on` و تنظیمات `subdomain`.
- `subdomain.url` و `preview_url_suffix` ممکن است حتی وقتی endpoint غیرفعال است وجود داشته باشند؛ وجود URL به معنی live یا enabled بودن نیست.
- وضعیت `subdomain.enabled` باید جداگانه بررسی شود و پس از آن Health واقعی نیز لازم است.
- مجوزهای GET در OpenAPI شامل Workers Metadata Read-Only، Workers Scripts Read، Workers Content Read-Only و نقش‌های بالاتر است.

### مسیر Script با مسیر Worker Resource یکی نیست

`GET /accounts/{account_id}/workers/scripts/{script_name}`

این endpoint برای Download Worker Script است و پاسخ آن محتوای Script به شکل multipart است؛ نباید برای خواندن metadata یا workers.dev URL استفاده شود.

در مقابل:
- `GET /accounts/{account_id}/workers/scripts` فهرست Scriptها را می‌دهد.
- `GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain` وضعیت فعال‌بودن workers.dev همان Script را می‌دهد.
- `GET /accounts/{account_id}/workers/workers/{worker_id}` اطلاعات Worker Resource و URL را می‌دهد.

### زیردامنه سطح Account

مسیر فقط-خواندنی:

`GET /accounts/{account_id}/workers/subdomain`

خروجی شامل `result.subdomain` است. این مقدار Account-wide است، نه مخصوص یک Worker.

ساخت آن عملیات جداگانه و تغییردهنده است:

`PUT /accounts/{account_id}/workers/subdomain`

با بدنه `{ "subdomain": "..." }` و مجوز Workers Admin یا Workers Scripts Write. VIRAN نباید در جریان Provisioning آن را بدون تأیید مستقل کاربر ایجاد یا تغییر دهد؛ ابتدا فقط وجود آن را می‌خواند. اگر وجود نداشته باشد، Provisioning باید متوقف شود و نیاز به تصمیم صریح کاربر ثبت شود.

### اصلاح کد و آزمون

- تابع `getCloudflareWorkerScript` اکنون از Worker Resource endpoint استفاده می‌کند.
- شناسه immutable در `workerId`، نام Worker در `id`، و زمان‌های واقعی `createdOn`، `updatedOn` و `deployedOn` نگهداری می‌شوند.
- URL فقط وقتی پذیرفته می‌شود که HTTPS، میزبان workers.dev و بدون path/query/fragment باشد.
- تست‌ها پاسخ Resource API را بررسی می‌کنند؛ GET Script Download دیگر به‌عنوان JSON metadata فرض نمی‌شود.
- تابع `getCloudflareWorkersAccountSubdomain` فقط GET انجام می‌دهد و Account subdomain را ایجاد یا تغییر نمی‌دهد.

این اصلاح هنوز فقط در سطح API client و تست mock است. هیچ API Remote اجرا نشده و هیچ Worker، Script، Account Subdomain، Secret، Binding یا Deployment تغییر نکرده است.
