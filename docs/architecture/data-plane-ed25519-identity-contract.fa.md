# قرارداد هویت و امضای Data Plane با Ed25519

**وضعیت:** تصمیم معماری پیشنهادی برای بازبینی؛ هنوز پیاده‌سازی اجرایی یا Migration نیست.  
**وابستگی:** PR18 — تأیید قابلیت Ed25519 در Worker Runtime.  
**دامنه:** هویت منبع، Registry کلید عمومی، امضای Usage Batch و Final Watermark، چرخش و ابطال کلید.  
**محدودیت:** هیچ Secret، Binding، Worker، D1، DO، Account یا منبع Cloudflare تغییر نمی‌کند و هیچ Deploy انجام نمی‌شود.

## ۱. نتیجه و انتخاب

برای احراز اصالت گزارش‌های Data Plane، **Ed25519 با کلید خصوصی مختص هر Source Instance و کلید عمومی ثبت‌شده در Control Plane** انتخاب پیشنهادی این قرارداد است.

HMAC سراسری فعلی برای مرز اعتماد چند Worker/چند Account کافی نیست؛ sourceInstanceId داخل payload نیز به‌تنهایی هویت رمزنگاری‌شده ایجاد نمی‌کند.

PR18 نشان داد محیط تست Worker عملیات تولید کلید، export/import کلید Raw و PKCS#8، امضا و Verify را اجرا می‌کند و payload یا signature دستکاری‌شده را رد می‌کند. این نتیجه فقط سازگاری API رمزنگاری را ثابت می‌کند؛ نه Provisioning کلید، Producer واقعی، امنیت Secret، Registry یا مسیر Production را.

## ۲. هویت Source Instance

source_instance_id شناسه پایدار و غیرقابل‌استفاده‌مجدد یک استقرار منطقی Data Plane است؛ نه شناسه isolate، درخواست، اجرای موقت یا نام Worker.

Registry منبع باید حداقل این اطلاعات را نگه دارد:

- source_instance_id: شناسه یکتا و immutable.
- provider_account_id: شناسه داخلی Account میزبان؛ هرگز از payload فرستنده به‌عنوان مدرک اعتماد پذیرفته نمی‌شود.
- worker_id و شناسه استقرار: اتصال منبع به Worker/Deployment مشخص.
- status: یکی از provisioning، active، suspended، revoked، quarantined.
- زمان‌های ایجاد، فعال‌سازی، تعلیق و ابطال به‌همراه actor/audit.

قواعد:

1. یک Source Instance به یک استقرار مشخص تعلق دارد.
2. دو Worker یا دو Account مستقل نمی‌توانند یک Source Instance و کلید خصوصی مشترک داشته باشند.
3. ایجاد Deployment جدید یا انتقال به Account دیگر باید سیاست صریح حفظ یا تعویض Source Instance داشته باشد؛ شناسه قبلی خودکار به استقرار جدید منتقل نمی‌شود.
4. شناسه داخل گزارش فقط پس از تطبیق با Registry و Lease معتبر است.
5. Source غیرفعال، تعلیق‌شده، قرنطینه یا ابطال‌شده گزارش جدید قابل‌اعتماد تولید نمی‌کند.

## ۳. قرارداد کلید

الگوریتم نسخه اول ثابت است: Ed25519.

هر کلید Registry دارای این مشخصات است:

- key_id: شناسه یکتای immutable کلید.
- source_instance_id: منبع مالک کلید.
- key_version: عدد صحیح افزایشی و یکتا در محدوده همان Source.
- algorithm: مقدار ثابت Ed25519.
- public_key_raw: دقیقاً ۳۲ بایت؛ ذخیره با Base64URL بدون padding یا BLOB، فقط یک قالب در DDL نهایی.
- status: active، verify_only، revoked.
- valid_from، verify_until، created_at، revoked_at.

کلید خصوصی:

- فقط در همان Data Plane deployment نگهداری می‌شود.
- هرگز در D1، DO، Bot، پنل، گزارش، Outbox یا کانفیگ مشتری قرار نمی‌گیرد.
- در log، exception، telemetry یا audit ثبت نمی‌شود.
- برای نسخه اول می‌تواند به‌صورت Secret مختص همان Worker/Environment provision شود؛ روش تولید، انتقال و بازیابی آن باید پیش از پیاده‌سازی عملیاتی جداگانه آزموده شود.
- Control Plane فقط کلید عمومی را دریافت و ثبت می‌کند؛ دریافت private key در Control Plane ممنوع است.

### ثبت کلید عمومی

ثبت کلید نباید صرفاً با ارسال source_instance_id و public key انجام شود. جریان پیشنهادی:

1. Control Plane یک Source Instance در حالت provisioning ایجاد می‌کند.
2. کلید در محیط مقصد تولید می‌شود و private key در همان محیط باقی می‌ماند.
3. مقصد با private key یک challenge یک‌بارمصرف و کوتاه‌عمر را امضا می‌کند.
4. Control Plane امضا را با public key ارائه‌شده Verify می‌کند و مالکیت کلید را به Source در حال Provisioning متصل می‌سازد.
5. پس از بررسی Account/Worker و ثبت audit، Source و کلید به active می‌روند.

Challenge باید به Source ID، Key ID، نسخه قرارداد، nonce تصادفی، زمان انقضا و هدف ثبت کلید مقید باشد؛ replay آن باید رد شود. API و مکانیزم اجرایی این جریان هنوز تعریف یا ساخته نشده است.

## ۴. امضای Usage Batch و Final Watermark

امضا روی **بایت‌های خام UTF-8 بدنه HTTP** انجام می‌شود؛ نه روی JSON parse و سپس stringify‌شده. این انتخاب نیاز به توافق بر ترتیب propertyها یا canonicalization مجدد را برای امضای HTTP حذف می‌کند.

هدر پیشنهادی:

X-Viran-Signature: ed25519=<base64url-signature>

امضا ۶۴ بایت است و Base64URL بدون padding خواهد بود.

بدنه هر گزارش باید شامل این فیلدهای احراز هویت باشد:

- schemaVersion
- sourceInstanceId
- keyId
- keyVersion

این فیلدها تا قبل از Verify صرفاً selector غیرقابل‌اعتماد برای یافتن رکورد احتمالی کلید هستند. هیچ مجوزی از مقدار آن‌ها استنتاج نمی‌شود.

برای جداسازی دامنه امضا و جلوگیری از استفاده یک امضا در نوع پیام دیگر، داده امضاشونده به شکل زیر ساخته می‌شود:

- Usage: UTF8("VIRAN-DP-USAGE-V1\0") به‌علاوه rawBody
- Finalization: UTF8("VIRAN-DP-FINALIZE-V1\0") به‌علاوه rawBody

بنابراین امضای Usage Batch را نمی‌توان به‌عنوان امضای Final Watermark بازاستفاده کرد.

### ترتیب اعتبارسنجی

1. محدودیت اندازه بدنه و قالب هدر بررسی شود.
2. JSON فقط برای استخراج selectorهای احتمالی sourceInstanceId، keyId، keyVersion parse شود؛ هنوز هیچ اثر حسابداری مجاز نیست.
3. Source و Key از D1 خوانده شوند.
4. الگوریتم، Source ownership، Key ID/version، وضعیت کلید و بازه اعتبار بررسی شود.
5. امضا روی بایت‌های خام با Ed25519 Verify شود.
6. فقط پس از Verify، schema کامل، شناسه‌ها، Lease، Assignment، Worker، Epoch، زمان مشاهده، Sequence و محدودیت‌ها اعتبارسنجی شوند.
7. D1 triggerها و قیود اتمیک همچنان مرجع نهایی حسابداری هستند.

هر خطا باید fail-closed باشد. هیچ fallback خودکار به HMAC یا الگوریتم ضعیف‌تر مجاز نیست. مهاجرت از HMAC باید نسخه‌دار و صریح باشد؛ یک درخواست نباید با شکست Ed25519 به مسیر HMAC برگردد.

## ۵. اتصال کلید به Lease

هنگام صدور Stream Lease، Control Plane باید کلید فعال Source را انتخاب و هویت آن را در Lease pin کند:

source_instance_id + key_id + key_version

این مقادیر پس از صدور immutable هستند. Batch و Final Watermark فقط با همان کلید pin‌شده پذیرفته می‌شوند؛ کلید فعال جدید به‌صورت خودکار برای Leaseهای قبلی جایگزین نمی‌شود.

Leaseهای فعلی هنوز key_id و key_version را pin نمی‌کنند. اضافه‌کردن این فیلدها نیازمند Migration و مسیر صدور Stream Lease واقعی است؛ در این PR انجام نمی‌شود.

## ۶. Rotation و Revocation

### Rotation عادی

1. کلید جدید با نسخه بزرگ‌تر ثبت و مالکیت آن اثبات می‌شود.
2. کلید جدید active می‌شود.
3. کلید قبلی به verify_only می‌رود.
4. Leaseهای موجود همچنان به کلید قبلی pin هستند و فقط تا cutoff همان Lease قابل Verify خواهند بود.
5. پس از پایان تمام cutoffهای وابسته و دوره نگهداری audit، کلید قبلی می‌تواند از Verify خارج شود.

در هر لحظه برای یک Source فقط یک کلید برای صدور Lease جدید active است؛ چند کلید ممکن است برای Verify Leaseهای قبلی verify_only باشند.

### Revocation اضطراری

revoked به معنی رد فوری امضاهاست، حتی اگر Lease قبلی به آن کلید pin شده باشد. رزرو Leaseهای متأثر آزاد نمی‌شود؛ آن‌ها باید به وضعیت uncertain/quarantine و رسیدگی کنترل‌شده منتقل شوند. Revocation هرگز به‌عنوان دلیل تسویه یا صفر بودن مصرف استفاده نمی‌شود.

تغییر وضعیت کلید، actor، زمان، دلیل و Sourceهای متأثر باید audit شود. حذف فیزیکی رکورد کلید ممنوع است.

## ۷. Replay و ترتیب Sequence

امضای معتبر به‌تنهایی تازگی یا یکتایی گزارش را ثابت نمی‌کند. کنترل replay همچنان بر عهده شناسه Batch، idempotency key، قید یکتای Lease/Sequence، hash payload و وضعیت ثبت‌شده D1 است.

**مبنای Sequence هنوز در این PR تعیین تکلیف نشده است.** قید UNIQUE(lease_id, sequence_number) در Migration 0009 فقط یکتایی را تضمین می‌کند و به‌تنهایی صفرمبنا یا یک‌مبنا بودن را اثبات نمی‌کند. از طرف دیگر، سند فعلی Final Watermark صراحتاً Sequence را از ۱ آغاز می‌کند و برای Stream خالی مقدار ۰ می‌خواهد؛ در حالی‌که قراردادهای دیگر و مسیر DO/D1 به نگاشت‌های متفاوت اشاره کرده‌اند.

بنابراین تا پایان ممیزی یکپارچه کد Producer، مسیر Usage Ingestion، Triggerهای D1، قرارداد Final Watermark و نگاشت DO→D1:
- هیچ مبنای Sequence جدیدی تصویب نمی‌شود.
- هیچ مقدار finalSequenceNumber برای Stream خالی در این سند تثبیت نمی‌شود.
- هیچ Migration یا تفسیر مجدد داده‌های موجود مجاز نیست.
- تصمیم نهایی باید یک نگاشت صریح و آزمون‌پذیر بین شماره Batch، sequence ذخیره‌شده در D1 و watermark نهایی ارائه کند.

## ۸. رابطه با Final Watermark و حسابداری

Final Watermark باید همان هویت Source/Key/Lease را حمل کند و با کلید pin‌شده و دامنه امضای مخصوص خودش Verify شود.

امضای معتبر فقط اصالت پیام را ثابت می‌کند. آزادسازی رزرو همچنان منوط به همه شروط قرارداد Final Watermark است:

- تطبیق کامل هویت Lease و Stream؛
- دریافت تا reporting cutoff؛
- پیوستگی کامل Sequence؛
- نبود Batch بالاتر از Watermark یا تعارض حل‌نشده؛
- برابری دقیق مجموع Upload و Download با شمارنده نهایی؛
- وضعیت رزرو held و ثبت release در تراکنش اتمیک D1.

نبود Watermark، کلید ناشناخته، امضای نامعتبر، Sequence gap، counter mismatch یا کلید revoked هرگز به آزادسازی خودکار منجر نمی‌شود.

## ۹. ناسازگاری‌های مستندات که این قرارداد حل می‌کند

| موضوع | قرارداد نسخه اول |
|---|---|
| الگوریتم گزارش‌ها | Ed25519 |
| کلید خصوصی | مختص یک Data Plane deployment؛ خارج از Control Plane |
| کلید عمومی | Registry مرکزی، متصل به Source و نسخه |
| امضای HTTP | بایت‌های خام UTF-8 بدنه |
| جداسازی نوع پیام | domain separation برای Usage و Finalization |
| شناسه کلید | key_id به‌علاوه key_version |
| Sequence | هنوز حل‌نشده؛ نیازمند ممیزی قراردادها و مسیر DO→D1 |
| Stream خالی | هنوز حل‌نشده؛ مقدار نهایی نباید حدس زده شود |
| Rotation | کلید قدیمی verify-only برای Leaseهای pin‌شده |
| Revocation | رد فوری؛ رزرو متأثر held می‌ماند |
| HMAC | بدون fallback یا downgrade خودکار |

## ۱۰. دروازه‌های لازم پیش از پیاده‌سازی

1. بازبینی و تصویب این قرارداد هویت و Envelope.
2. طراحی DDL منبع و Registry کلید با قیود مالکیت، نسخه، وضعیت و audit.
3. طراحی و تست Provisioning امن و اثبات مالکیت کلید بدون انتقال private key به Control Plane.
4. طراحی صدور Stream Lease با pin کردن Source/Key.
5. تست‌های ثابت امضا، header parsing، key lookup، source mismatch، key version mismatch، rotation، revocation، replay و درخواست‌های هم‌زمان.
6. اتصال امضای Batch به مسیر D1 و سپس Final Watermark به release؛ بدون دور زدن triggerهای حسابداری.
7. فقط پس از وجود Producer واقعی و عبور همه تست‌ها، ارزیابی فعال‌سازی محیطی.

## ۱۱. نکات امنیتی و ابهام‌های باز

### اثبات مالکیت کلید در برابر اثبات هویت استقرار

امضای challenge فقط ثابت می‌کند درخواست‌دهنده private key متناظر را در اختیار دارد؛ به‌تنهایی ثابت نمی‌کند آن کلید متعلق به Cloudflare Account یا Worker ادعاشده است. اتصال Source به Account/Worker باید از یک مسیر Control Plane مجاز و مستقل از ادعای payload انجام شود. actor مجاز باید Source را برای Account موردنظر ایجاد/تأیید کند و رابطه Account، Worker، Deployment و Source در Registry ثبت شود. اگر API یا مدرک قابل‌اتکایی برای اثبات این رابطه در دسترس نباشد، Provisioning باید متوقف بماند؛ صرفاً موفقیت challenge برای فعال‌سازی کافی نیست.

### Parsing امن Envelope

چون امضا روی بایت‌های خام است اما selectorها از JSON استخراج می‌شوند، پیاده‌سازی باید:
- فقط UTF-8 معتبر و Content-Type مورد انتظار را بپذیرد؛ اندازه بدنه را پیش از parse محدود کند.
- JSON دارای کلید تکراری، encoding مبهم، فیلدهای تکراری/متناقض یا ساختار غیرمجاز را رد کند.
- selectorهای key/source را فقط برای lookup اولیه استفاده کند؛ هیچ authorization قبل از Verify انجام نشود.
- پس از Verify، همان بایت‌های خام و همان parse نتیجه‌دار مبنای ادامه پردازش باشند؛ parse دوم با رفتار متفاوت ممنوع است.
- الگوریتم، domain و نسخه قرارداد را از allowlist سمت سرور تعیین کند؛ فرستنده حق انتخاب الگوریتم یا downgrade ندارد.
- امضای هدر را با طول دقیق ۶۴ بایت، Base64URL canonical و بدون padding بررسی کند.

### سازگاری با مسیر فعلی HMAC

پیاده‌سازی فعلی Usage Ingestion از هدر HMAC-SHA256، بدنه خام و parser/schema قدیمی استفاده می‌کند و هنوز فیلدهای schemaVersion، keyId و keyVersion را ندارد. قرارداد Ed25519 تا زمانی که نسخه‌بندی endpoint/envelope، کلید Registry و مسیر migration مشخص نشده، جایگزین عملیاتی آن نیست. هیچ درخواست نباید با شکست Verify در یک مسیر به الگوریتم دیگر fallback کند.

## ۱۲. مرز این تغییر

- فقط این سند معماری افزوده می‌شود.
- هیچ Runtime، endpoint، D1 schema، Migration، Trigger، binding یا secret تغییر نمی‌کند.
- هیچ کلید واقعی تولید یا ذخیره نمی‌شود.
- هیچ منبع Cloudflare ایجاد، ویرایش یا حذف نمی‌شود.
- هیچ Deploy، فروش یا Provisioning واقعی فعال نمی‌شود.
