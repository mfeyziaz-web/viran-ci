# ممیزی مرز Data Plane Provider و مدل Worker در D1

تاریخ: 2026-12-09  
شاخه: `develop`  
HEAD مبنا: `b6e8eba658e2932978e5724453729af10ce37e19`

## دامنه

ممیزی فقط‌خوانیِ قرارداد `src/providers/data-plane.ts`، تست Provider، جداول `cloudflare_accounts` و `workers` در Migration 0001، Migration 0013 و APIهای Cloudflare Worker موجود. هیچ کد اجرایی، Migration، Secret، Binding، منبع Remote یا Deployment تغییر نکرد.

## نتیجه اصلی: دو چرخه عمر متفاوت داریم

قرارداد فعلی `DataPlaneProvider` برای عملیات یک اشتراک روی Worker تخصیص‌یافته است:
- `provision(request)` با `subscriptionId`، `assignmentId`، `workerId`، حجم و انقضا کار می‌کند و Credential اشتراک را برمی‌گرداند.
- `suspend/resume/revoke` نیز روی `assignmentId` عمل می‌کنند.
- این قرارداد Worker زیرساختی را در Cloudflare ایجاد، نسخه‌بندی یا Deploy نمی‌کند.

بنابراین نباید ساخت/انتشار Worker حساب Cloudflare را به‌زور داخل `DataPlaneProvider.provision()` ادغام کنیم. دو سطح مستقل لازم است:

1. **Infrastructure Provider** در سطح Cloudflare Account: ایجاد/خواندن Worker Resource، بارگذاری Version، انتشار Deployment، فعال‌سازی endpoint و reconciliation.
2. **Data Plane Provider** در سطح Worker/Assignment: پذیرش اتصال، اعمال سیاست اشتراک، صدور/ابطال Credential و در آینده گزارش مصرف.

این تفکیک مانع از آن می‌شود که هر خرید اشتراک به اشتباه Worker زیرساختی تازه بسازد یا عملیات حساب Cloudflare با Provision اشتراک مخلوط شود.

## وضعیت فعلی Schema

### `cloudflare_accounts` — Migration 0001
- شناسه داخلی VIRAN و Cloudflare Account ID یکتا هستند.
- API Token به‌صورت `api_token_ciphertext` و `token_key_version` ذخیره می‌شود.
- وضعیت حساب و آخرین موفقیت/خطای API نگهداری می‌شود.
- ثبت حساب و رمزگشایی Token برای Provider helper وجود دارد؛ اما چرخه عملیاتی Rotation کلید/Token و Secret واقعی هنوز وصل نشده است.

### `workers` — Migration 0001
- `id` داخلی VIRAN، `account_id`، `worker_name` و `service_url` دارد.
- نام Worker در هر Account یکتا است.
- وضعیت عملیاتی و Health Check نگهداری می‌شود.
- **Cloudflare Worker immutable resource ID، Version ID، Deployment ID، عملیات Provisioning یا وضعیت فعال‌سازی workers.dev در این جدول ذخیره نمی‌شوند.**

### Migration 0013
- `vless_endpoint_metadata_json` را nullable اضافه می‌کند.
- NULL به معنی endpoint تأییدنشده است و Resolver/Issuance باید fail-closed بمانند.
- این Migration مالکیت یا اصالت metadata را به‌تنهایی اثبات نمی‌کند؛ نوشتن آن باید فقط از مسیر Provisioner مورد اعتماد و پس از Health Check موفق انجام شود.

## API Client موجود

`src/services/cloudflare-workers-api.ts` در حال حاضر فقط GETهای خواندنی دارد:
- بررسی دسترسی Token به Workers API؛
- فهرست Scriptها؛
- خواندن وضعیت workers.dev برای یک Script؛
- خواندن Worker Resource؛
- خواندن Account-level workers.dev subdomain.

`src/services/cloudflare-worker-infrastructure-api.ts` اکنون فقط ایجاد **Worker Resource record** را با مالکیت‌سنجی و reconciliation انجام می‌دهد. این تابع:
- ابتدا Worker را می‌خواند؛
- Worker هم‌نامِ فاقد نشانگر مالکیت VIRAN را conflict می‌داند و هرگز overwrite نمی‌کند؛
- Worker جدید را با `workers.dev` و Preview خاموش می‌سازد؛
- پس از POST، GET می‌کند و مالکیت را بررسی می‌کند؛
- در نتیجه نامشخص POST، POST را کورکورانه تکرار نمی‌کند.

این عملیات هنوز به Admin Handler، ثبت حساب یا سرویس Provisioning متصل نیست. هیچ API write واقعی انجام نشده است.

## شکاف‌های قطعی پیش از Infrastructure Provider

1. **شناسه و وضعیت زیرساخت:** باید Cloudflare Worker Resource ID، آخرین Version/Deployment شناخته‌شده، وضعیت workers.dev و Operation ID قابل بازیابی ذخیره شود. فیلدهای فعلی برای reconciliation کافی نیستند.
2. **Idempotency در مرز Remote:** پس از timeout ممکن است Cloudflare Worker را ساخته باشد ولی پاسخ به Control Plane نرسیده باشد. Retry نباید Worker تکراری بسازد؛ ابتدا باید با Account ID و نام پایدار Worker وضعیت Remote را بخواند و reconcile کند.
3. **تفکیک Version از Deployment:** ساخت Version نباید ناخواسته ترافیک را جابه‌جا کند. پارامتر `deploy` در API Create Worker Version باید صریحاً `false` باشد؛ انتشار باید عملیات جدا و کنترل‌شده باشد.
4. **Endpoint عمومی:** ساخت Worker و انتشار نسخه به‌تنهایی مجوز فعال‌سازی عمومی نیست. workers.dev باید تا پایان Health Check خاموش بماند و فعال‌سازی آن یک مرحله جدا باشد.
5. **Account-level subdomain:** اگر Account هنوز workers.dev subdomain نداشته باشد، ایجاد آن تغییر Account-wide است؛ این کار از قبل مجوز کاربر را ندارد و نباید خودکار انجام شود.
6. **Token و مجوزها:** Token فقط در Control Plane رمزگشایی شود؛ هر درخواست به Account ID ثبت‌شده محدود بماند. هیچ Token نباید به Worker Data Plane، D1 event، Outbox یا Log منتقل شود.
7. **مالکیت Worker:** وجود Script هم‌نام به‌تنهایی ثابت نمی‌کند VIRAN مالک آن است. Worker موجود ناشناس نباید overwrite یا Deploy شود. باید نشانگر مالکیت/برچسب یا metadata قابل تأیید تعریف شود؛ در غیر این صورت Provisioner باید آن را conflict بداند.
8. **محدودیت رایگان:** API Provisioning رایگان بودن اجرای Data Plane، BIC روی workers.dev، محدودیت مصرف و امکان اتصال واقعی کلاینت‌ها را اثبات نمی‌کند. این موارد همچنان نیازمند آزمون مستقل‌اند.

## ممیزی تکمیلی: بارگذاری نخستین Version و Deployment

مستندات رسمی Cloudflare سه مسیر را از هم جدا می‌کنند:

1. **Create Worker Resource**: ایجاد رکورد/منبع Worker؛ به‌تنهایی کد اجرایی را بارگذاری نمی‌کند.
2. **Create Worker Version**: مسیر `POST /accounts/{account_id}/workers/workers/{worker_id}/versions` نسخه را می‌سازد. بدنه JSON می‌تواند `main_module` و `modules` داشته باشد؛ محتوای ماژول از طریق `content_base64` و `content_type` فرستاده می‌شود. پارامتر Query به نام `deploy` اگر `true` باشد نسخه را با ۱۰۰٪ ترافیک Deploy می‌کند؛ VIRAN باید آن را صریحاً `false` بفرستد.
3. **Create Deployment**: مسیر Deployment جداگانه است و تعیین می‌کند کدام Version ترافیک واقعی را دریافت کند.

### یافته مهم درباره Script Upload قدیمی

مسیر `PUT /accounts/{account_id}/workers/scripts/{script_name}` مسیر قدیمی Upload Worker است. مستندات Deployment Management می‌گویند Script Upload API به‌صورت پیش‌فرض Version جدید را می‌سازد و آن را روی ۱۰۰٪ ترافیک Deploy می‌کند. بنابراین این مسیر برای مرحله‌ای که باید Upload و Deployment کاملاً جدا باشند، انتخاب پیش‌فرض امنی نیست.

### ابهام حل‌نشده در اولین Upload

مستندات Deployment Management برای **اولین Upload با Wrangler** تصریح می‌کنند که `wrangler versions upload` برای Worker تازه‌ساخته‌شده کافی نیست و اولین ایجاد پروژه باید از مسیر C3 یا `wrangler deploy` انجام شود. این توضیح درباره Wrangler CLI است؛ از آن نمی‌توان نتیجه گرفت که API مستقیم Create Worker Version نیز روی Worker Resource تازه‌ساخته‌شده حتماً رد می‌شود یا حتماً پذیرفته می‌شود.

بنابراین این موضوع هنوز با API واقعی و بدون ایجاد منبع Remote آزمایش نشده است. در این مرحله نباید فرض کنیم که ساخت Worker Resource و سپس Create Version با `deploy=false` در همه حساب‌ها برای bootstrap کافی خواهد بود.

### Version URL و مرز آزمون

- Version URL برای آزمودن یک Version بارگذاری‌شده پیش از Deployment طراحی شده است.
- این URL از همان تنظیمات و منابع Production Worker استفاده می‌کند؛ محیط ایزوله Preview نیست.
- اگر `workers.dev` خاموش باشد، Version URL نیز به‌طور پیش‌فرض خاموش است؛ فعال‌کردن Version URL یک سطح دسترسی عمومی جداگانه ایجاد می‌کند.
- بنابراین نباید برای Health Check، Version URL را بی‌اجازه فعال کنیم یا آن را محیط تست ایزوله فرض کنیم.
- تست‌های محلی و Worker Runtime باید قبل از هر آزمون Remote انجام شوند. آزمون Remote نیازمند تأیید صریح کاربر، داده آزمایشی و بررسی جداگانه ریسک دسترسی عمومی است.

### تصمیم اجرایی فعلی

- API قدیمی Script Upload را برای bootstrap خودکار انتخاب نمی‌کنیم، چون رفتار پیش‌فرض آن Deployment را نیز انجام می‌دهد.
- مسیر مستقیم Create Worker Version با `deploy=false` گزینه مطلوب برای جداسازی Upload/Deployment است، اما پذیرش اولین Version روی Worker Resource تازه‌ساخته‌شده هنوز اثبات نشده است.
- پیش از پیاده‌سازی یک زنجیره خودکار، باید این ابهام در قرارداد و state machine ثبت شود. هیچ مسیر جایگزینی نباید به‌طور پنهان Deployment یا فعال‌سازی endpoint انجام دهد.
- ایجاد Deployment و فعال‌سازی workers.dev/Version URL همچنان مراحل مستقل و محافظت‌شده خواهند بود.

## طرح اجرایی پیشنهادی

- یک ماژول مستقل `CloudflareWorkerInfrastructureProvider` بسازیم؛ قرارداد `DataPlaneProvider` فعلی فقط برای عملیات اشتراک باقی بماند.
- API Client تغییردهنده با Fetch mock ساخته شود؛ عملیات آن دقیق و مجزا باشد: `createWorkerResource`، `createWorkerVersion`، `createDeployment`، `setWorkerSubdomainEnabled`.
- Create Version باید `deploy=false` را صریحاً در Query بفرستد و پاسخ Version ID/number را اعتبارسنجی کند.
- پیش از هر write، state موجود از Cloudflare خوانده و مالکیت Worker بررسی شود.
- عملیات‌ها با شناسه پایدار و state machine داخلی قابل retry/reconcile باشند؛ هر مرحله پس از پاسخ نامشخص باید با GET بازیابی شود، نه با تکرار کورکورانه POST.
- Migration بعدی باید به‌صورت additive، شناسه Remote و state/operation history را ثبت کند؛ طراحی دقیق آن قبل از پیاده‌سازی و تست migration chain انجام شود.
- فعال‌سازی workers.dev و هر آزمون Remote نیازمند تأیید جداگانه کاربر است.

## ترتیب پیشنهادی بعدی

1. طراحی قرارداد و state machine برای bootstrap اولیه، Version upload، Deployment و endpoint activation.
2. پیاده‌سازی API Client Create Version با `deploy=false` و Fetch mock؛ بدون API واقعی.
3. تست idempotency/reconciliation نسخه با tag پایدار و GET فهرست Versionها؛ بدون retry کورکورانه.
4. تعیین تکلیف اولین Version روی Worker Resource تازه‌ساخته‌شده؛ تا وقتی اثبات نشده، Provisioning خودکار را کامل اعلام نکنیم.
5. طراحی Migration additive برای Remote IDs و operation state.
6. پیاده‌سازی Deployment جداگانه، با Guard و بدون فراخوانی در مسیر عادی.
7. فعال‌سازی workers.dev یا Version URL فقط پس از Health Check و تأیید صریح Remote از کاربر.

## وضعیت در پایان ممیزی

- قرارداد فعلی Data Plane فقط سطح اشتراک را پوشش می‌دهد؛ Provider زیرساختی کامل Cloudflare هنوز وجود ندارد.
- Schema فعلی برای ثبت کامل چرخه عمر Worker Remote کافی نیست.
- Create Worker Resource در کد با Mock تست شده؛ هنوز Version upload، Deployment و endpoint activation پیاده نشده‌اند.
- رفتار اولین Create Version روی Worker Resource تازه‌ساخته‌شده هنوز از API واقعی تأیید نشده است.
- هیچ Worker یا Account موجودی دستکاری نشده است.
- هیچ API write واقعی، Migration، Secret، Binding یا Deployment انجام نشده است.
- این ممیزی به‌تنهایی اثبات نمی‌کند VLESS روی workers.dev برای همه کلاینت‌ها یا ISPها کار خواهد کرد.
