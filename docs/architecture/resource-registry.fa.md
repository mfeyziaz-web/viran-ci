# قرارداد Resource Registry و تفکیک ظرفیت از پایش VIRAN

**تاریخ:** 2026-12-04  
**شاخه:** develop  
**وضعیت:** تصمیم تفکیک تأیید شده؛ فهرست منابع واقعی و آستانه‌های عددی هنوز نیازمند آزمون عملیاتی است.

## 1. تصمیم پایه

VIRAN دو طبقه داده دارد:

1. **Reservable Resources:** منابعی که ظرفیت عملیاتی معتبر، واحد مشخص، روش اندازه‌گیری قابل اتکا و امکان رزرو اتمیک دارند. فقط این منابع اجازه دارند در `capacity_pools` ظاهر شوند و در `capacity_reservations` رزرو شوند.
2. **Telemetry Metrics:** شاخص‌هایی برای سلامت، کیفیت، انتخاب Worker، هشدار و تشخیص حادثه. این شاخص‌ها به‌تنهایی ظرفیت قابل تخصیص نیستند و نباید در محاسبه occupied یا آزادسازی Reservation وارد شوند.

وجود عدد، نمودار یا Observation به‌تنهایی مجوز رزرو نیست.

## 2. معیار ورود یک منبع به Resource Registry قابل رزرو

یک منبع فقط زمانی `reservable=1` می‌گیرد که همه موارد زیر اثبات شده باشند:

- تعریف دقیق منبع و واحد اندازه‌گیری دارد.
- ظرفیت عملیاتی آن از منبع معتبر به دست می‌آید؛ مقدار نامعلوم با NULL نمایش داده می‌شود و رزرو را می‌بندد.
- میزان اشغال یا تعهد آن قابل محاسبه و با Assignment مشخص قابل انتساب است.
- رزرو، commit و release آن در D1 اتمیک و idempotent است.
- اندازه‌گیری آن دارای epoch/sequence یا شناسه رویداد و روش جلوگیری از دوباره‌شماری است.
- آزمون بار و هم‌زمانی نشان داده‌اند ظرفیت بیش از حد تخصیص داده نمی‌شود، یا over-capacity به‌درستی تشخیص داده و تخصیص جدید مسدود می‌شود.
- معلوم است کاهش ظرفیت عملیاتی، stale data، خرابی Worker و دیررسیدن گزارش چه رفتاری ایجاد می‌کنند.

اگر حتی یکی از این شروط برقرار نباشد، آن مورد telemetry یا candidate باقی می‌ماند؛ نباید به‌صورت حدسی Pool ساخته شود.

## 3. مدل پیشنهادی Resource Registry

Registry باید مرجع ثابت تعریف منابع باشد. برای MVP می‌تواند در کد نسخه‌بندی‌شده باشد؛ اگر نیاز به تغییر از طریق پنل یا مدیریت چند محیط ایجاد شد، به جدول D1 منتقل می‌شود. در هر دو حالت، داده‌های Pool باید با نسخه تعریف منبع سازگار باشند.

فیلدهای منطقی:

| فیلد | معنا |
|---|---|
| resource_type | شناسه ثابت و یکتا |
| category | reservable یا telemetry |
| unit | واحد canonical |
| allowed_accounting_modes | روش‌های مجاز حسابداری |
| measurement_kind | cumulative / delta / gauge |
| aggregation_rule | روش تفسیر داده |
| scope_support | account / worker / assignment |
| authoritative_source | منبع معتبر داده |
| attribution_required | الزام انتساب به Assignment |
| enabled | فعال بودن تعریف برای استفاده جدید |
| registry_version | نسخه تعریف |

قواعد:
- `resource_type` شناسه قراردادی است؛ تغییر معنای آن با ویرایش ساده مجاز نیست. تغییر semantics نیازمند نوع جدید یا migration کنترل‌شده است.
- `unit` در تمام Poolها و گزارش‌های همان نوع ثابت است.
- `allowed_accounting_modes` باید صریح باشد؛ همه منابع الزاماً هر دو روش measured و commitment را پشتیبانی نمی‌کنند.
- `measurement_kind` قرارداد اندازه‌گیری است و با accounting_mode یکی نیست.
- `enabled=0` مانع ایجاد Pool/Reservation جدید می‌شود، اما تاریخچه قبلی را حذف نمی‌کند.
- `registry_version` باید در تصمیم انتخاب و گزارش ممیزی قابل ردیابی باشد.

## 4. فهرست اولیه شاخص‌های پایشی

موارد زیر برای پایش و رتبه‌بندی Worker مفیدند؛ در نسخه اولیه **Pool قابل رزرو نیستند**:

| metric_type پیشنهادی | واحد | نوع | کاربرد |
|---|---|---|---|
| heartbeat_age_ms | ms | gauge | تازگی heartbeat |
| service_check_latency_ms | ms | gauge | کیفیت مسیر واقعی سرویس |
| service_error_rate_bps | basis points | gauge/windowed | نرخ خطا در پنجره زمانی |
| active_connections | connection | gauge | تعداد اتصال جاری؛ فعلاً telemetry تا اثبات سقف و attribution |
| worker_request_rate | requests/second | gauge/windowed | شدت درخواست |
| worker_compute_usage | واحد دقیق منبع/بازه | gauge یا cumulative پس از تعیین منبع | بار پردازشی |
| usage_queue_depth | batches | gauge | عقب‌ماندگی صف |
| usage_queue_oldest_age_ms | ms | gauge | سن قدیمی‌ترین batch |
| usage_queue_ack_latency_ms | ms | gauge | تأخیر تأیید گزارش |
| account_api_failure_count | count/window | delta یا windowed | سلامت مدیریت حساب |
| worker_memory_pressure | درصد یا واحد provider | gauge | فشار حافظه، فقط در صورت دسترسی معتبر |

این فهرست قرارداد مفهومی است؛ وجود هر metric در داده‌های واقعی Cloudflare یا امکان اندازه‌گیری دقیق آن هنوز ادعا نمی‌شود. منبع، تناوب، کیفیت و دسترس‌پذیری هر metric باید جداگانه اثبات شود.

Telemetry می‌تواند در `capacity_observations` با `capacity_pool_id=NULL` ثبت شود؛ scope آن همچنان باید دقیقاً یکی از account، worker یا assignment باشد. Observation پایشی نباید شمارنده Pool را تغییر دهد.

## 5. منابع قابل رزرو: وضعیت فعلی

در این مرحله هیچ منبع فنی Cloudflare بدون مدرک عملیاتی به‌عنوان ظرفیت قطعی قابل رزرو اعلام نمی‌شود.

### 5.1 نامزدها، نه تصمیم نهایی

| resource_type پیشنهادی | واحد احتمالی | وضعیت | شرط ورود به Pool |
|---|---|---|---|
| concurrent_session_slots | connection | candidate | شمارش دقیق اتصال‌های فعال و انتساب به Assignment، سقف عملیاتی قابل دفاع و تست فشار |
| assignment_commitment_slots | assignment | candidate | تعریف ظرفیت سیاستی و تضمین عدم دوباره‌رزرو؛ نباید به‌جای ظرفیت واقعی provider معرفی شود |
| gateway_tunnel_slots | tunnel | خارج از MVP فعلی | فقط در صورت راه‌اندازی Gateway مستقل و اثبات کنترل datapath |

این موارد هنوز برای ساخت Pool در محیط تولید مجاز نیستند. نامزد بودن به معنی تصویب نهایی نیست.

### 5.2 مواردی که نباید به‌عنوان ظرفیت رزرو شوند

- نرخ خطا، latency و heartbeat.
- عمق صف و تأخیر ACK.
- وضعیت API یا اعتبار Token.
- تعداد درخواست‌ها در پنجره زمانی، مگر آنکه سقف مشخص و قرارداد سهمیه‌بندی مستقل تعریف شده باشد.
- تخمین ظرفیت بدون منبع و confidence کافی.
- مقدار عملیاتی نامعلوم یا stale.

این موارد می‌توانند eligibility و ranking را تغییر دهند، اما به‌تنهایی `reserved_amount` یا `consumed_amount` را تغییر نمی‌دهند.

## 6. قواعد ارتباط Registry با Capacity Pool

- هر `capacity_pools.resource_type` باید در Registry وجود داشته و `category='reservable'` و `enabled=1` داشته باشد.
- Pool فقط با unit، accounting_mode و measurement_kind مجاز Registry ساخته می‌شود.
- Pool قراردادهای accounting_mode و measurement_kind خود را پس از ایجاد immutable نگه می‌دارد.
- هر Reservation Item باید از Pool معتبر و سازگار با Assignment استفاده کند.
- یک telemetry metric با `capacity_pool_id=NULL` هرگز Reservation را آزاد نمی‌کند.
- اگر Observation قرار است Pool را تغییر دهد، باید Pool مشخص، metric mapping معتبر، واحد سازگار و attribution لازم را داشته باشد.
- Observation سطح Account یا Worker به‌تنهایی برای آزادسازی measured reservation یک Assignment کافی نیست؛ آزادسازی باید با اندازه‌گیری معتبر و منتسب به همان Assignment انجام شود.
- در صورت اختلاف Registry version، گزارش قدیمی باید بر اساس نسخه قرارداد زمان تولیدش اعتبارسنجی شود؛ تغییر معنای resource_type نباید داده تاریخی را بی‌صدا بازتفسیر کند.

## 7. تفاوت accounting_mode و measurement_kind

این دو محور مستقل‌اند:

- `accounting_mode='measured'`: اشغال از مصرف اندازه‌گیری‌شده به‌علاوه رزرو تشکیل می‌شود.
- `accounting_mode='commitment'`: اشغال از تعهد ثبت‌شده به‌علاوه رزرو تشکیل می‌شود.
- `measurement_kind='cumulative'`: مقدار تجمعی؛ delta از مقدار معتبر قبلی در همان epoch محاسبه می‌شود.
- `measurement_kind='delta'`: هر رویداد یکتا یک‌بار به مجموع افزوده می‌شود.
- `measurement_kind='gauge'`: مقدار جاری جایگزین مقدار قبلی می‌شود؛ جمع تجمعی انجام نمی‌شود.

قید مهم: gauge صرفاً نوع اندازه‌گیری است. تا زمانی که semantics آن برای یک منبع مشخص تعریف نشده، نباید فرض شود مقدار gauge مستقیماً با `consumed_amount` جمع یا از آن کم شود. برای هر resource_type باید mapping صریح به شمارنده/وضعیت Pool وجود داشته باشد.

## 8. تغییر پیشنهادی در مدل داده

برای جلوگیری از مخلوط‌شدن داده‌های پایشی و ظرفیت:

1. `capacity_observations` می‌تواند هر دو نوع داده را نگه دارد، اما فقط Observation دارای Pool و mapping معتبر اجازه تغییر Pool را دارد.
2. افزودن فیلد منطقی `observation_purpose` با مقادیر `capacity_accounting` و `telemetry_only` پیشنهاد می‌شود؛ مقدار باید با وجود/عدم وجود Pool و نوع metric سازگار باشد.
3. اگر جدول مشترک موجب پیچیدگی یا ریسک در Triggerها شود، جداول جداگانه telemetry و capacity_observations انتخاب امن‌تری است. این انتخاب نهایی پس از طراحی DDL و تست قیود انجام می‌شود.
4. `capacity_pools` فقط برای منابع قابل رزرو ساخته می‌شود؛ telemetry-only هیچ Pool ندارد.

## 9. آزمون‌های پذیرش

- ثبت metric پایشی بدون Pool مجاز باشد و هیچ شمارنده Pool را تغییر ندهد.
- تلاش برای ساخت Pool با resource_type از category telemetry رد شود.
- ساخت Pool با واحد یا measurement_kind ناسازگار با Registry رد شود.
- گزارش ظرفیت بدون source معتبر، scope معتبر یا sequence/epoch لازم رد شود.
- Observation سطح Worker نتواند Reservation منتسب به Assignment را آزاد کند.
- تکرار همان delta event دوباره شمارنده را افزایش ندهد.
- cumulative قدیمی یا sequence تکراری اثر افزایشی نداشته باشد.
- gauge مقدار جاری را جایگزین کند و به‌صورت delta تجمعی جمع نشود.
- registry_version در گزارش و تصمیم قابل ردیابی باشد.
- غیرفعال‌کردن resource_type ایجاد Pool و Reservation جدید را متوقف کند، بدون حذف تاریخچه.

## 10. موارد باز پیش از DDL ظرفیت

1. فهرست واقعی منابع قابل رزرو پس از آزمون runtime و Cloudflare limits.
2. منبع authoritative و تناوب اندازه‌گیری هر منبع.
3. انتخاب قطعی بین Registry ثابت در کد یا جدول D1 برای نسخه MVP.
4. تصمیم نهایی درباره جدول مشترک Observation یا تفکیک جدول telemetry.
5. mapping دقیق هر resource_type و measurement_kind به شمارنده‌های Pool.
6. تعریف stale threshold، confidence threshold و safety margin برای هر منبع.
7. تعیین اینکه active_connections پس از آزمون دقیقاً telemetry باقی می‌ماند یا می‌تواند منبع measured قابل رزرو شود.

## 11. وضعیت

- تفکیک Reservable Resources از Telemetry Metrics با تأیید مالک پروژه انجام شد.
- این سند قرارداد طبقه‌بندی و معیار پذیرش را ثبت می‌کند.
- هیچ منبع فنی هنوز به‌عنوان ظرفیت تولیدی قطعی اعلام نشده است.
- هنوز SQL DDL، Migration یا تست واقعی D1 برای Registry/Pool ایجاد نشده است.

**گام بعد:** طراحی دقیق `capacity_reservations` و `capacity_reservation_items` با قیود اتصال به Assignment و Pool؛ سپس طراحی inbox/observation و Triggerهای مربوط به ثبت و آزادسازی ظرفیت.


## 12. تکمیل قرارداد Registry: هویت stream اندازه‌گیری

برای هر منبعی که cumulative یا delta است، Epoch و Sequence باید در محدوده stream مستقل تفسیر شوند، نه صرفاً در سطح Assignment.

شناسه منطقی stream از ترکیب زیر تشکیل می‌شود:

`assignment_id + capacity_pool_id + source + source_instance_id + metric_type + stream_id`

- هر stream Epoch مستقل دارد.
- Sequence فقط در همان stream و Epoch ترتیب‌دهی و یکتا می‌شود.
- تغییر metric یا stream نباید با Sequence stream دیگر تعارض پیدا کند.
- برای Delta، وجود شناسه رویداد پایدار و یکتا شرط اثرگذاری حسابداری است.
- Registry باید مشخص کند هر resource_type چه metric و streamهایی را می‌پذیرد و چه منبعی authoritative است.

این تعریف هویت stream، معنای resource_type یا accounting_mode را تغییر نمی‌دهد؛ فقط دامنه deduplication و مقایسه اندازه‌گیری را دقیق می‌کند.

## 13. وضعیت

- دامنه Measurement Epoch/Sequence در سطح stream مستقل تکمیل شد.
- این قرارداد همچنان فهرست منابع واقعی و آستانه‌های عملیاتی را باز می‌گذارد.
