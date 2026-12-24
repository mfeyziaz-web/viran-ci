# ممیزی مرز Data Plane Provider و چرخه عمر Worker در Cloudflare

تاریخ: 2026-12-09  
شاخه: `develop`  
آخرین کد آزمایش‌شده در این مرحله: `fd079802342fd438de4fc4eb04dc64fd0ad008e8`

## دامنه

این سند، چرخه عمر Worker Resource، Version و Deployment را از هم جدا می‌کند. مستندات رسمی Cloudflare و قراردادهای موجود VIRAN بررسی شده‌اند. هیچ درخواست Write به Cloudflare ارسال نشده و هیچ Worker، Version، Deployment، Subdomain، Secret، Binding یا منبع Remote ساخته یا تغییر داده نشده است.

## تفکیک دو چرخه عمر

قرارداد `DataPlaneProvider` فعلی برای عملیات یک اشتراک روی Worker تخصیص‌یافته است:
- `provision(request)` با `subscriptionId`، `assignmentId`، `workerId`، حجم و انقضا کار می‌کند و Credential اشتراک را برمی‌گرداند.
- `suspend/resume/revoke` نیز روی `assignmentId` عمل می‌کنند.
- این قرارداد Worker زیرساختی را در Cloudflare ایجاد، نسخه‌بندی یا Deploy نمی‌کند.

بنابراین دو سطح مستقل لازم است:

1. **Infrastructure Provider** در سطح Cloudflare Account: ایجاد/خواندن Worker Resource، بارگذاری Version، انتشار Deployment، فعال‌سازی endpoint و reconciliation.
2. **Data Plane Provider** در سطح Worker/Assignment: پذیرش اتصال، اعمال سیاست اشتراک، صدور/ابطال Credential و در آینده گزارش مصرف.

این تفکیک مانع از آن می‌شود که هر خرید اشتراک به اشتباه Worker زیرساختی تازه بسازد یا عملیات حساب Cloudflare با Provision اشتراک مخلوط شود.

## وضعیت Schema فعلی

### `cloudflare_accounts` — Migration 0001
- شناسه داخلی VIRAN و Cloudflare Account ID یکتا هستند.
- API Token به‌صورت `api_token_ciphertext` و `token_key_version` ذخیره می‌شود.
- وضعیت حساب و آخرین موفقیت/خطای API نگهداری می‌شود.
- رمزگشایی Token برای Provider helper وجود دارد؛ اما Secret واقعی و چرخه عملیاتی Rotation هنوز وصل نشده‌اند.

### `workers` — Migration 0001 و 0013
- `id` داخلی VIRAN، `account_id`، `worker_name` و `service_url` دارد.
- نام Worker در هر Account یکتا است.
- وضعیت عملیاتی و Health Check نگهداری می‌شود.
- `vless_endpoint_metadata_json` در Migration 0013 nullable است؛ NULL به معنی endpoint تأییدنشده است و Resolver/Issuance باید fail-closed بمانند.
- **Cloudflare Worker immutable resource ID، Version ID، Deployment ID، operation state یا وضعیت فعال‌سازی workers.dev در Schema فعلی ثبت نمی‌شوند.**

### API Client موجود
`src/services/cloudflare-workers-api.ts` عملیات خواندنی دارد. `src/services/cloudflare-worker-infrastructure-api.ts` ایجاد Worker Resource را با نشانگر مالکیت و reconciliation انجام می‌دهد. `src/services/cloudflare-worker-version-api.ts` بارگذاری Version را با `deploy=false` و reconciliation مبتنی بر tag/fingerprint پیاده می‌کند. این توابع به مسیر Admin/Provisioning متصل نیستند و با Fetch mock آزمایش می‌شوند؛ هیچ API write واقعی انجام نشده است.

## مدل رسمی Cloudflare: Resource، Version، Deployment

Cloudflare صریحاً Version را snapshot کد و پیکربندی Worker می‌داند و Deployment را مشخص‌کننده Version یا Versionهایی که ترافیک واقعی را دریافت می‌کنند. این دو یکی نیستند.

### 1. Worker Resource
- ایجاد Worker Resource از مسیر `POST /accounts/{account_id}/workers/workers` انجام می‌شود.
- این مرحله به‌تنهایی کد اجرایی قابل سرویس‌دهی را اثبات نمی‌کند.
- نشانگر مالکیت VIRAN باید پیش از هر تغییر بعدی بررسی شود. Worker هم‌نامِ فاقد نشانگر مالکیت نباید adopt، overwrite یا Deploy شود.

### 2. Version
- ایجاد Version از مسیر `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` انجام می‌شود.
- `deploy` پارامتر Query اختیاری است؛ فقط وقتی `true` باشد Cloudflare Deployment ایجاد می‌کند که ۱۰۰٪ ترافیک را به Version جدید می‌فرستد.
- VIRAN باید `deploy=false` را صریحاً ارسال کند، نه اینکه به default اتکا کند.
- Version می‌تواند annotationهای `workers/tag` و `workers/message` داشته باشد. Tag حداکثر ۱۰۰ بایت است.
- فهرست Versionها از مسیر `GET /accounts/{account_id}/workers/workers/{worker_id}/versions` خوانده می‌شود.
- Version retention طبق مستندات Cloudflare محدود است (۳۰ روز)؛ بنابراین D1 باید شناسه‌ها و تاریخچه عملیاتی موردنیاز VIRAN را مستقل نگه دارد و نباید فهرست Versionهای Cloudflare را آرشیو دائمی فرض کند.

### 3. Deployment — مسیر API متفاوت
- API رسمی Create Deployment از مسیر **`POST /accounts/{account_id}/workers/scripts/{script_name}/deployments`** است.
- این مسیر از namespace قدیمی/Script-based استفاده می‌کند؛ نباید آن را به اشتباه به `/workers/workers/{worker_id}/deployments` تبدیل کنیم.
- بدنه باید `strategy: "percentage"` و آرایه `versions` داشته باشد.
- سهم همه Versionهای موجود در آرایه باید جمعاً ۱۰۰ باشد؛ هر `version_id` باید UUID باشد.
- برای اولین انتشار VIRAN، سیاست محدود و قابل پیش‌بینی این است: دقیقاً یک Version شناخته‌شده با سهم ۱۰۰٪. هیچ تقسیم ترافیک، canary یا gradual rollout بدون طراحی و تأیید مستقل مجاز نیست.
- Deployment annotation می‌تواند `workers/message` و `workers/triggered_by` داشته باشد. می‌توان پیام یکتای عملیات VIRAN را برای reconciliation ثبت کرد.
- GET فهرست Deploymentها و GET یک Deployment باید پیش و پس از عملیات استفاده شوند تا نتیجه واقعی ترافیک و نسخه‌ها تأیید شود.

### نکته سازگاری دو API
Create Version در namespace `workers/workers/{worker_id}/versions` است، اما Create Deployment در namespace `workers/scripts/{script_name}/deployments` است. این دو مسیر در مستندات رسمی وجود دارند؛ بااین‌حال هنوز با حساب Remote آزمایش نشده که Worker Resource ساخته‌شده با مسیر جدید، در همه حساب‌ها و وضعیت‌ها از مسیر Script-based Deployment نیز قابل انتشار باشد. این یک شرط سازگاری باز است و نباید با تست Mock یا صرف وجود دو صفحه مستندات، اثبات‌شده اعلام شود.

## رفتار نامشخص و Idempotency

Cloudflare برای POST Create Version یا Create Deployment در قرارداد بررسی‌شده، یک Idempotency-Key عمومی که بتوان به آن اتکا کرد ارائه نمی‌کند. بنابراین VIRAN باید عملیات را در Control Plane ثبت و نتیجه را با GET reconcile کند.

### Version
- قبل از POST، Version list خوانده شود.
- برای هر عملیات یک tag پایدار و fingerprint محتوای canonical ساخته شود.
- اگر tag از قبل وجود دارد و fingerprint یکسان است، Version قبلی استفاده شود.
- اگر tag وجود دارد ولی fingerprint متفاوت است، conflict؛ نه overwrite.
- اگر POST timeout/5xx/409 داشت، Version list دوباره خوانده شود؛ POST کورکورانه تکرار نشود.
- اگر GET هم نامشخص باشد، state باید `outcome_unknown` باقی بماند و عملیات دستی/بازیابی شود.

### Deployment
- قبل از POST، Deployment list خوانده شود.
- یک operation marker یکتا در `workers/message` و fingerprint از مجموعه دقیق Version IDها و درصدهای ترافیک ثبت شود.
- پس از POST نامشخص، Deployment list دوباره خوانده و marker، Version IDها، percentage و strategy تطبیق داده شوند.
- اگر marker پیدا شد و payload دقیقاً یکسان بود، نتیجه reconcile شود.
- اگر marker با payload متفاوت وجود داشت، conflict.
- اگر marker یافت نشد ولی GET موفق بود، نتیجه هنوز نامشخص است؛ POST دوم به‌صورت خودکار انجام نشود، چون تأخیر فهرست یا وضعیت Remote می‌تواند ایجاد تکراری پنهان کند.
- قبل از Deployment باید مطمئن شویم هیچ عملیات انتشار هم‌زمان برای همان Worker در جریان نیست.

## Rollback و کنترل انتشار

- Rollback نیز یک Deployment جدید به Version قبلی است؛ نباید صرفاً DELETE Deployment قبلی تلقی شود.
- Version قبلی باید هنوز موجود و معتبر باشد؛ Version ID و payload آن پیش از rollback خوانده شود.
- `force=true` نباید پیش‌فرض باشد؛ مستندات آن را برای دور زدن برخی موانع انتشار، از جمله rollback بعد از تغییر Secret، معرفی می‌کنند. استفاده از آن نیازمند policy و تأیید جداگانه است.
- هیچ rollback خودکاری نباید در صورت ابهام در انتشار اجرا شود.
- ساخت Deployment با سهم ۱۰۰٪ تغییر واقعی مسیر ترافیک است؛ این مرحله حتی اگر API call ساده باشد، یک عمل production است و باید در Guard جداگانه باشد.

## Endpoint و Health Check

- ایجاد Worker، بارگذاری Version و Deployment به معنی فعال‌سازی workers.dev نیست.
- workers.dev و Preview باید تا پایان مراحل آماده‌سازی خاموش بمانند.
- فعال‌سازی per-Worker workers.dev باید عملیات جدا باشد و تنها پس از Health Check کنترل‌شده انجام شود.
- ایجاد Account-level workers.dev subdomain یک تغییر Account-wide است و بدون تأیید صریح کاربر نباید انجام شود.
- Version URL محیط تست ایزوله نیست و به تنظیمات/منابع Worker مربوط است؛ فعال‌سازی آن هم دسترسی عمومی جداگانه ایجاد می‌کند. برای Health Check نباید آن را بی‌اجازه فعال کرد.
- BIC روی workers.dev و سازگاری واقعی کلاینت‌ها/ISPها هنوز با آزمون میدانی تأیید نشده است. شرط «کاملاً رایگان» پابرجاست؛ هیچ محصول پولی Cloudflare در مسیر پیش‌فرض وارد نمی‌شود.

## داده‌هایی که Migration آینده باید پوشش دهد

Migration بعدی باید additive و قبل از هر اتصال عملیاتی طراحی شود. حداقل نیازها:
- `cloudflare_worker_id` و نام Script دقیق Remote؛
- آخرین `version_id` و `version_number` تأییدشده؛
- آخرین `deployment_id` و fingerprint نسخه/درصد ترافیک؛
- وضعیت workers.dev و Preview، به‌صورت مقدار Remote خوانده‌شده؛
- وضعیت چرخه عمر زیرساخت (مثلاً resource_pending، resource_ready، version_upload_pending، version_ready، deployment_pending، deployed، endpoint_pending، endpoint_ready، failed، outcome_unknown)؛
- operation ID پایدار، operation kind، request fingerprint، started_at، last_checked_at، attempt metadata و safe error code؛
- ثبت تاریخچه عملیات به‌صورت append-only یا جدول operation log جدا، به‌طوری‌که retry وضعیت قبلی را بازنویسی و پنهان نکند.
- هیچ Token خام، private key، credential مشتری یا payload حساس نباید در operation log قرار گیرد.

قیود DB باید تضمین کنند یک Worker در هر لحظه حداکثر یک عملیات تغییر‌دهنده زیرساخت فعال داشته باشد. قفل/lease عملیات باید در صورت crash قابل بازیابی باشد و expiration آن باعث retry کورکورانه POST نشود.

## ترتیب اجرایی پیشنهادی

1. قرارداد state machine و operation log را طراحی و review کنیم.
2. Create Version API را با `deploy=false`، ownership check، tag و fingerprint در CI آزمایش کنیم.
3. مسیر Deployment API را فقط به‌صورت Mock طراحی کنیم؛ ابتدا GET list/get و سپس POST با سهم دقیق ۱۰۰٪ و marker یکتا.
4. تست timeout-after-deployment، concurrent deploy، marker conflict، wrong version, percentage sum, unknown GET و rollback را بنویسیم.
5. Migration additive برای Worker Remote IDs و operation log را روی زنجیره واقعی Migrationها در تست SQLite/Worker Runtime اعتبارسنجی کنیم.
6. بعد از تأیید کاربر، در صورت تمایل یک آزمون Remote کنترل‌شده با Worker آزمایشی جداگانه طراحی شود؛ تا قبل از آن هیچ API write واقعی انجام نشود.
7. فعال‌سازی workers.dev، Health Check از بیرون، و هر Deployment production نیازمند تأیید جداگانه است.

## وضعیت در پایان ممیزی

- CI شماره ۳۱۸ برای کد Create Version موفق شده است: ۵۵۸ تست در ۳۵ فایل، Typecheck و Deploy Guard.
- این موفقیت فقط صحت تست‌های محلی/Worker Runtime و Mock را نشان می‌دهد؛ API واقعی Cloudflare یا سازگاری دو namespace را اثبات نمی‌کند.
- Create Deployment هنوز پیاده‌سازی نشده است.
- هیچ Migration جدیدی برای Remote IDs یا operation log اعمال نشده است.
- هیچ Cloudflare API write واقعی، Worker/Version/Deployment، Secret، Binding یا endpoint فعال نشده است.
- انتشار و تغییر منابع Remote همچنان پشت Deploy Guard و نیازمند مجوز صریح باقی می‌ماند.
