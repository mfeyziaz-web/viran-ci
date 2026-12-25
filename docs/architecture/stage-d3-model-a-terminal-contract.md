# قرارداد چرخهٔ Terminal در مدل A برای D3-D

## وضعیت

این سند تصمیم معماری تأییدشدهٔ مدل A را به قرارداد اجرایی قابل‌آزمون تبدیل می‌کند. این PR فقط مستندات است؛ هیچ کد اجرایی، migration، binding، secret، route عمومی، Cloudflare resource، deployment، webhook، cron یا ترافیک زنده‌ای ایجاد یا تغییر نمی‌دهد.

- مدل: **یک Byte Grant برای هر اتصال**
- تمدید Grant در همان اتصال: ممنوع
- Grant بعدی: فقط در اتصال جدید و پس از Admission مستقل
- سقف بایت، TTL، lease و deadlineهای عددی: هنوز تعیین نشده‌اند.
- PR باید Draft و باز بماند.

## 1. چرخهٔ عمر قطعی مدل A

1. درخواست جدید پس از احراز هویت و بررسی وضعیت اشتراک دریافت می‌شود.
2. Quota Ledger قطعی و منطبق با snapshot تجاری اشتراک provision/readback می‌شود.
3. Coordinator برای همان هویت اتصال یک slot pending رزرو می‌کند.
4. Admission Saga یک Session و فقط Grant با sequence برابر 1 ایجاد می‌کند.
5. هویت کامل و snapshot Grant از Ledger دوباره خوانده و تطبیق داده می‌شود.
6. Coordinator فعال می‌شود و bridge فقط همان Grant را bind می‌کند.
7. bridge upload و download را از یک بودجهٔ مشترک کم می‌کند. هیچ Grant جایگزین یا تمدید درون اتصال مجاز نیست.
8. پایان اتصال وارد یکی از مسیرهای terminal تعریف‌شده در این سند می‌شود.
9. Grant فقط پس از گزارش idempotent و readback قطعی settle می‌شود.
10. Coordinator فقط پس از settlement قطعی و ثبت/تأیید terminal evidence بسته می‌شود. نتیجهٔ مبهم به uncertain می‌رود و slot آزاد نمی‌شود.

## 2. دو نوع terminal evidence

### 2.1 پایان مشاهده‌شده از peer

برای close تمیز peer، قرارداد فعلی حفظ می‌شود: رویداد close واقعاً از WebSocket دریافت شده، wasClean برابر true و code برابر 1000 باشد؛ هویت اتصال و fencing token نیز باید منطبق باشند.

close محلی که سرور آغاز کرده، peer evidence محسوب نمی‌شود.

### 2.2 پایان آغازشده توسط سرور

برای quota_exhausted و grant_expired، الزام به peer close نادرست است؛ زیرا سرور خودش اتصال را خاتمه می‌دهد و ممکن است peer هرگز close تمیز ارسال نکند. در این دو حالت، مسیر جداگانهٔ **server-terminal evidence** لازم است.

این evidence تنها وقتی قابل‌قبول است که همهٔ شرایط زیر برقرار باشند:

- علت terminal دقیقاً یکی از quota_exhausted یا grant_expired باشد؛ local_close، خطای transport، TCP EOF، backpressure و خطای نامعلوم مشمول این مسیر نیستند.
- bridge قبلاً با Grant معتبر و هویت منطبق start شده باشد.
- evidence درون runtime مورد اعتماد Relay و نه از ورودی مشتری ساخته شود.
- شامل connectionId، grantId، sessionId، subscriptionId، workerId، assignmentId، sourceInstanceId، measurementEpoch و fencingToken باشد.
- شامل شمارنده‌های نهایی bytesUp و bytesDown و مجموع برابر با جمع آن‌ها باشد.
- زمان مشاهدهٔ terminal و شناسهٔ پایدار evidence ثبت شود.
- هر دو pump خاتمه یافته باشند و هیچ عملیات forward/write/send در حال اجرا باقی نمانده باشد.
- شمارنده‌ها snapshot نهایی همان بودجهٔ مشترک Grant باشند؛ هیچ دادهٔ پذیرفته‌نشده یا مبهمی به‌عنوان مصرف قطعی گزارش نشود.
- terminal به‌صورت یک‌بارمصرف و idempotent پردازش شود؛ retry باید همان evidence ID و همان payload را به کار ببرد.

اگر هر شرطی اثبات نشود، Grant و Coordinator در وضعیت uncertain باقی می‌مانند. close محلی، timeout، TCP EOF یا حدس دربارهٔ بسته‌شدن peer جایگزین evidence نیست.

## 3. ترتیب settlement و آزادسازی

برای هر دو نوع terminal:

1. identity و fencing token با رکورد Coordinator و Grant تطبیق داده شود.
2. گزارش Grant با report ID پایدار و bytesUp/bytesDown نهایی ثبت شود.
3. Quota Ledger دوباره خوانده شود و وضعیت settled، report ID، Grant ID و مقادیر گزارش دقیقاً تطبیق داده شوند.
4. Coordinator از active به closing منتقل شود.
5. terminal evidence به‌صورت پایدار به رکورد اتصال متصل شود.
6. Coordinator از نظر هویت، fencing token، state بسته و evidence ID دوباره خوانده شود.
7. فقط پس از readback نهایی closed، slot قابل‌آزادسازی است.

در صورت شکست یا پاسخ نامعلوم در هر مرحله:
- عملیات با همان شناسه‌ها و payload replay می‌شود.
- Grant به‌صورت حدسی refund یا settled نمی‌شود.
- Coordinator آزاد نمی‌شود.
- reconciliation باید بتواند آخرین مرحلهٔ قطعی را از readback تشخیص دهد.

برای server-terminal evidence، مرحلهٔ ثبت evidence باید جایگزین شرط peer-close در terminal orchestrator شود؛ نه اینکه wasClean یا close code مصنوعی تولید شود. مدل دادهٔ Coordinator ممکن است به فیلد عمومی‌تر terminalEvidenceId و نوع evidence نیاز داشته باشد؛ تغییر نام یا schema باید پس از بررسی migration و سازگاری تاریخی طراحی شود.

## 4. رفتار مشتری پس از پایان Grant

پیشنهاد اجرایی مدل A:

- پایان Grant به معنی پایان همان اتصال است؛ تمدید بی‌صدا در همان WebSocket وجود ندارد.
- اگر اشتراک هنوز فعال و quota قابل‌استفاده باقی مانده باشد، کلاینت می‌تواند اتصال جدید برقرار کند. اتصال جدید، admission و Grant جدید با Session/Connection identity جدید می‌گیرد.
- اگر حجم اشتراک تمام شده، زمان اشتراک منقضی شده، یا اشتراک غیرفعال/لغو شده باشد، اتصال جدید رد می‌شود.
- سرور نباید برای دور زدن سقف اشتراک، quota باقی‌مانده را خارج از Ledger محاسبه کند.
- retry کلاینت باید backoff محدود و قابل‌پیکربندی داشته باشد؛ مقادیر عددی retry هنوز تصویب نشده‌اند.
- شکست مبهم terminal نباید با ساخت اتصال جدید و نادیده‌گرفتن reservation قبلی جبران شود؛ reconciliation ابتدا باید وضعیت قبلی را تعیین کند.

این رفتار reconnect یک اتصال جدید است، نه تمدید Grant در اتصال موجود.

## 5. مرزهای زمانی و policyهای نسخه‌دار

هیچ مقدار عددی از این PR تصویب نمی‌شود. قبل از پیاده‌سازی باید policy نسخه‌دار و سروری این موارد را مشخص کند:

- منبع و نسخهٔ policy برای requestedBytes؛ ورودی مشتری و quota کل اشتراک منبع معتبر نیستند.
- Grant TTL و رابطهٔ آن با Coordinator lease.
- reporting cutoff و مهلت نگهداری گزارش.
- مرجع ساعت، تحمل اختلاف clock، رفتار clock عقب‌رونده و زمان‌های ثابت در retry.
- backoff و سقف تلاش reconnect مشتری.
- مهلت reconciliation برای terminalهای uncertain و retention آن‌ها.

مقدار ۶۰۰٬۰۰۰ میلی‌ثانیهٔ فعلی فقط constraint موجود reporting cutoff است؛ نباید به‌عنوان Grant TTL، تمدید یا مهلت آزادسازی تفسیر شود. تغییر آن نیازمند بررسی جداگانهٔ مدل و تست‌های سازگاری است.

## 6. ماتریس پذیرش و failure injection

| سناریو | نتیجهٔ مورد انتظار |
|---|---|
| peer clean close معتبر | settle دقیق گزارش، readback، سپس Coordinator closed |
| quota exhaustion پس از forward نهایی و پایان هر دو pump | server-terminal evidence، settle دقیق، سپس closed |
| grant expiry پیش از پذیرش chunk جدید | server-terminal evidence با شمارندهٔ نهایی، سپس settlement |
| close محلی عادی بدون peer evidence | uncertain؛ بدون آزادسازی |
| TCP EOF یا transport error | uncertain؛ بدون آزادسازی حدسی |
| خطا یا پاسخ نامعلوم هنگام settle | readback با همان report ID؛ در صورت عدم اثبات uncertain |
| crash پس از settlement و پیش از Coordinator close | retry همان evidence/report؛ reconcile و تکمیل close |
| crash پس از beginClose | readback وضعیت closing و تکمیل idempotent |
| fencing token یا هویت نامنطبق | رد/uncertain؛ هیچ release |
| replay با payload یا evidence متفاوت | conflict؛ هیچ overwrite یا release |
| reconnect با اشتراک فعال و quota باقیمانده | Session و Connection جدید؛ Grant sequence 1 در Session جدید |
| reconnect پس از اتمام quota یا انقضای اشتراک | رد پیش از شروع Relay |

## 7. دامنهٔ پیاده‌سازی بعدی

پس از تثبیت این قرارداد، پیاده‌سازی باید در PRهای کوچک و جدا انجام شود:

1. مدل typed برای peer-close و server-terminal evidence، بدون جعل close event.
2. تکمیل bridge برای snapshot نهایی فقط پس از پایان pumpها و ثبت علت terminal.
3. تغییر terminal orchestrator برای پذیرش دو مسیر evidence مجزا و حفظ ترتیب settle/readback/close.
4. تست‌های unit و failure-injection برای تمام سناریوهای جدول بالا.
5. تست‌های idempotency، fencing، quota accounting و Coordinator occupancy.
6. بازبینی مستقل clock policy و migration compatibility پیش از هر تغییر schema.

هیچ route عمومی یا deployment تا تکمیل تست‌ها و مجوز صریح جداگانه فعال نمی‌شود.

## معیار توقف

اگر runtime نتواند پایان تمام عملیات forward و snapshot شمارنده‌ها را به‌طور قطعی اثبات کند، server-terminal evidence معتبر نیست و D3-D باید متوقف بماند؛ آزادسازی حدسی مجاز نیست.
