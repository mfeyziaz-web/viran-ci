# طراحی مدل D1 برای Source Registry و Ed25519 Key Registry

**وضعیت:** قرارداد پیشنهادی برای بازبینی؛ سند طراحی است و DDL اجرایی محسوب نمی‌شود.  
**وابستگی زنجیره‌ای:** PR19 قرارداد هویت ← PR20 طراحی Source/Key ← PR21 مدل custody ← PR22 تست mock.  
**مبنای Schema:** شاخه PR22، شامل Migrationهای 0001 تا 0023.  
**دامنه:** مدل رابطه‌ای D1، قیود، ایندکس‌ها، transitionها، challenge، audit و اتصال آینده به Lease.  
**محدودیت قطعی:** هیچ Migration، جدول، Trigger، Runtime، endpoint، Secret، Binding، Worker، Account یا منبع Cloudflare در این تغییر ساخته یا تغییر داده نمی‌شود.

## ۱. هدف و یافته‌های تأییدشده در Schema

در Migration 0001:

- `cloudflare_accounts.id` شناسه داخلی VIRAN است؛ `cloudflare_account_id` شناسه واقعی Cloudflare است.
- `workers.id` شناسه داخلی Worker است و `workers.account_id` به شناسه داخلی Account اشاره می‌کند.
- روی `workers(id, account_id)` قید یکتا وجود دارد؛ بنابراین FK مرکب می‌تواند مالکیت Worker را در سطح D1 enforce کند.
- وضعیت Worker شامل `provisioning`, `active`, `degraded`, `suspected`, `unhealthy`, `recovering`, `disabled`, `deleted` است.
- جدول `audit_logs` برای actor انسانی و رخدادهای عمومی وجود دارد، اما قرارداد append-only اختصاصی Source/Key در آن به‌تنهایی تعریف نشده است.

در Migrationهای 0007 و 0008:

- `usage_batches` دارای `source_instance_id` و `measurement_epoch` است.
- هویت Stream ثبت‌شده در Usage Batch immutable می‌شود.

در Migration 0009:

- `quota_leases` دارای `reporting_mode`, `session_id`, `source_instance_id`, `measurement_epoch` است.
- Trigger درج Lease جدید فعلاً فقط `quota_do_final` را می‌پذیرد؛ مسیر `data_plane_stream` هنوز قابل صدور نیست.
- هیچ ستون `signing_key_id` یا `signing_key_version` در Lease وجود ندارد.
- مسیر Usage Batch فعلی نیز برای گزارش Leaseهای DO-final صریحاً رد می‌شود.

بنابراین این طراحی فقط مدل Registry را مشخص می‌کند. وجود این جداول در آینده، به‌تنهایی Stream Lease، Producer، امضای گزارش یا Final Watermark را فعال نخواهد کرد.

## ۲. تصمیم‌های مدل داده

نام‌های پیشنهادی:

1. `data_plane_source_instances` — هویت منطقی سرویس Worker.
2. `data_plane_signing_keys` — فقط کلیدهای عمومی Ed25519.
3. `data_plane_key_challenges` — challenge یک‌بارمصرف برای اثبات possession.
4. `data_plane_source_events` — تاریخچه append-only چرخه عمر Source و Key.

Private key در هیچ‌یک از این جداول ذخیره نمی‌شود. D1 فقط metadata و public key را نگه می‌دارد.

تمام timestampها در D1 به‌صورت UTC Unix milliseconds و تمام شناسه‌ها به‌صورت opaque string ذخیره می‌شوند. شناسه Cloudflare واقعی نباید به‌جای کلید داخلی رابطه‌ها استفاده شود.

## ۳. جدول Source Instances

### فیلدهای پیشنهادی

| فیلد | نوع/قاعده | توضیح |
|---|---|---|
| `source_instance_id` | TEXT PRIMARY KEY | شناسه تصادفی، opaque و غیرقابل‌استفاده مجدد |
| `account_id` | TEXT NOT NULL | FK داخلی به `cloudflare_accounts.id` |
| `worker_id` | TEXT NOT NULL | شناسه داخلی Worker |
| `status` | TEXT NOT NULL | یکی از وضعیت‌های تعریف‌شده پایین |
| `created_at` | INTEGER NOT NULL | زمان ثبت |
| `activated_at` | INTEGER NULL | زمان فعال‌شدن موفق |
| `updated_at` | INTEGER NOT NULL | آخرین تغییر |
| `suspended_at` | INTEGER NULL | آخرین تعلیق جاری؛ برای تاریخچه کامل به event رجوع می‌شود |
| `revoked_at` | INTEGER NULL | زمان ابطال نهایی |
| `status_reason_code` | TEXT NULL | کد کنترل‌شده، بدون متن حساس |
| `created_by_user_id` | TEXT NULL | actor انسانی، در صورت وجود |

### وضعیت‌ها و معنای دقیق

- `provisioning`: ثبت اولیه؛ هیچ Lease جدید یا گزارش Usage پذیرفته نمی‌شود.
- `active`: در صورت مجاز بودن Worker، می‌تواند برای Lease جدید انتخاب شود و گزارش Leaseهای معتبر را ارائه کند.
- `suspended`: صدور Lease جدید ممنوع؛ گزارش Leaseهای قبلاً pin‌شده فقط در صورت اعتبار کلید و پنجره گزارش قابل بررسی است.
- `quarantined`: توقف پذیرش خودکار و نیازمند بررسی؛ هیچ رزروی صرفاً به‌خاطر قرنطینه آزاد نمی‌شود.
- `revoked`: وضعیت نهایی و غیرقابل‌بازگشت برای همان Source ID؛ تمام گزارش‌های جدید این Source رد می‌شوند.

بازفعال‌سازی Source تعلیق‌شده با همان شناسه ممکن است، اما بازگرداندن Source ابطال‌شده به وضعیت فعال مجاز نیست. برای Worker پس از ابطال، Source جدید با شناسه جدید فقط پس از تعیین تکلیف Source قبلی و ثبت دلیل قابل ایجاد است.

### قیود و ایندکس‌ها

- FK مرکب `(worker_id, account_id) -> workers(id, account_id)` با `ON DELETE RESTRICT`.
- قید یکتای مرکب `UNIQUE(source_instance_id, account_id, worker_id)` برای FKهای آینده.
- ایندکس یکتای جزئی روی `worker_id` برای وضعیت‌های `provisioning/active/suspended/quarantined`. در نتیجه برای هر Worker حداکثر یک Source عملیاتی یا نیازمند تعیین تکلیف وجود دارد؛ رکورد revoked تاریخی باقی می‌ماند.
- ایندکس جست‌وجوی `(account_id, status, updated_at)`.
- `source_instance_id`, `account_id`, `worker_id`, `created_at` پس از درج immutable هستند.
- حذف فیزیکی ممنوع است.
- وضعیت Worker و Account در زمان صدور Lease باید جداگانه بررسی شود. `source.status='active'` به‌تنهایی مجوز کافی نیست. در MVP صدور Lease فقط وقتی مجاز است که Worker وضعیت `active` داشته باشد و Account غیرفعال نباشد؛ وضعیت‌های degraded یا management_degraded باید طبق سیاست سلامت Worker جداگانه ارزیابی شوند، نه اینکه از challenge استنتاج شوند.

نکته مهم: این جدول رابطه داخلی Worker/Account را ثابت می‌کند، نه مدرک رمزنگاری‌شده‌ای از مالکیت حساب Cloudflare. مجوز ایجاد این association باید از Control Plane احراز‌شده و actor مجاز بیاید.

## ۴. جدول Signing Keys

### فیلدهای پیشنهادی

| فیلد | نوع/قاعده | توضیح |
|---|---|---|
| `key_id` | TEXT PRIMARY KEY | شناسه opaque و immutable |
| `source_instance_id` | TEXT NOT NULL | Source مالک |
| `key_version` | INTEGER NOT NULL CHECK > 0 | نسخه افزایشی در محدوده Source |
| `algorithm` | TEXT NOT NULL | فقط `Ed25519` |
| `public_key_raw` | BLOB NOT NULL | دقیقاً ۳۲ بایت |
| `status` | TEXT NOT NULL | `pending`, `active`, `verify_only`, `revoked` |
| `created_at` | INTEGER NOT NULL | زمان ثبت |
| `activated_at` | INTEGER NULL | زمان فعال‌سازی |
| `verify_until` | INTEGER NULL | آخرین زمان مجاز Verify برای verify_only |
| `revoked_at` | INTEGER NULL | زمان ابطال فوری |
| `status_reason_code` | TEXT NULL | کد دلیل کنترل‌شده |

### قیود

- `UNIQUE(source_instance_id, key_version)`.
- `UNIQUE(key_id, source_instance_id)` برای FK مرکب از Source Events.
- `UNIQUE(key_id, source_instance_id, key_version)` برای FK مرکب از Challenge و Lease.
- FK `source_instance_id` به Source با `ON DELETE RESTRICT`.
- فقط یک کلید `active` برای هر Source با partial unique index.
- چند کلید `verify_only` برای Leaseهای قبلی مجاز است.
- `length(public_key_raw)=32` و نوع ذخیره BLOB؛ Base64 به‌عنوان شکل دوم ذخیره نمی‌شود.
- الگوریتم فقط مقدار ثابت `Ed25519` است؛ هیچ الگوریتمی از payload فرستنده پذیرفته نمی‌شود.
- `key_id`, `source_instance_id`, `key_version`, `algorithm`, `public_key_raw`, `created_at` immutable هستند.
- حذف فیزیکی ممنوع؛ ابطال با transition و event ثبت می‌شود.

### تفاوت status و مجوز استفاده

- `active`: فقط وقتی Source نیز active است، برای Lease جدید قابل pin شدن است و برای Leaseهای pin‌شده قابل Verify است.
- `verify_only`: برای Lease جدید ممنوع؛ فقط Leaseهایی که همان `key_id + key_version` را قبلاً pin کرده‌اند تا `verify_until` قابل Verify هستند.
- `pending`: نه برای Lease جدید و نه برای گزارش پذیرفته نمی‌شود.
- `revoked`: حتی برای Leaseهای قبلی فوراً غیرقابل Verify است؛ Leaseهای وابسته باید quarantine/uncertain شوند و رزرو تا reconciliation معتبر held بماند.

D1 می‌تواند وضعیت و بازه زمانی را enforce کند، اما صحت امضای Ed25519 فقط در کد Worker/Control Plane با Web Crypto بررسی می‌شود.

## ۵. جدول Challenge

### هدف

Challenge فقط possession کلید خصوصی متناظر را اثبات می‌کند. این کار به‌تنهایی ثابت نمی‌کند Worker واقعاً متعلق به Cloudflare Account ادعاشده است.

### فیلدهای پیشنهادی

| فیلد | نوع/قاعده | توضیح |
|---|---|---|
| `challenge_id` | TEXT PRIMARY KEY | شناسه عملیات |
| `source_instance_id` | TEXT NOT NULL | Source موردنظر |
| `key_id` | TEXT NOT NULL | کلید pending موردنظر |
| `key_version` | INTEGER NOT NULL | نسخه دقیق |
| `purpose` | TEXT NOT NULL | `enrollment` یا `rotation` |
| `nonce_hash` | TEXT NOT NULL | Hash رمزنگاری‌شده nonce؛ nonce خام ذخیره نمی‌شود |
| `contract_version` | INTEGER NOT NULL | نسخه ثابت قرارداد challenge |
| `issued_at` | INTEGER NOT NULL | زمان صدور |
| `expires_at` | INTEGER NOT NULL | انقضای کوتاه‌عمر |
| `consumed_at` | INTEGER NULL | زمان مصرف موفق/نهایی |
| `result` | TEXT NOT NULL | `pending`, `verified`, `rejected`, `expired` |

قیود لازم:

- FK مرکب `(key_id, source_instance_id, key_version)` به Signing Keys.
- `expires_at > issued_at`.
- challenge فقط یک بار قابل مصرف است؛ پس از تعیین نتیجه تغییرناپذیر می‌شود.
- nonce خام، private key، Secret، token و signature خام در D1 یا log ذخیره نمی‌شوند.
- challenge باید به domain، purpose، Source، Key ID، version و contract version متصل باشد تا در endpoint یا هدف دیگری قابل replay نباشد.
- امضای challenge باید روی envelope canonical و domain-separated انجام شود.
- challenge منقضی یا مصرف‌شده هرگز تمدید یا دوباره فعال نمی‌شود؛ عملیات جدید challenge جدید می‌سازد.

### تراکنش مصرف

1. برنامه challenge را از D1 می‌خواند و زمان انقضا، Source، Key و purpose را بررسی می‌کند.
2. امضا را با public key ثبت‌شده Verify می‌کند.
3. فقط پس از Verify موفق، یک D1 batch اتمیک challenge را از pending به verified می‌برد و transitionهای Key/Source و event ممیزی متناظر را اعمال می‌کند.
4. UPDATE باید شرطی باشد: challenge هنوز pending، مصرف‌نشده و منقضی‌نشده باشد. اگر دو درخواست هم‌زمان برسند، فقط یکی مجاز است.
5. اگر هر بخش تراکنش شکست بخورد، هیچ Source یا Key فعال‌شده‌ای باقی نماند.

D1 Trigger نمی‌تواند Verify رمزنگاری انجام دهد؛ نتیجه Verify باید از کد معتبر و محدودشده بیاید و D1 فقط transition و مصرف یک‌باره را اتمیک کند.

## ۶. جدول Source Events و ممیزی

استفاده صرف از `audit_logs` برای این چرخه کافی فرض نمی‌شود؛ جدول اختصاصی پیشنهادی `data_plane_source_events` تاریخچه را مستقل و append-only نگه می‌دارد.

فیلدهای پیشنهادی:

- `event_id` TEXT PRIMARY KEY.
- `event_dedupe_key` TEXT NOT NULL UNIQUE؛ کلید idempotency قطعی رخداد.
- `source_instance_id` TEXT NOT NULL.
- `key_id` TEXT NULL.
- `event_type` TEXT NOT NULL و محدود به allowlist رخدادها.
- `actor_type` یکی از `admin`, `system`, `provisioner`.
- `actor_user_id` TEXT NULL؛ FK به users فقط برای actor انسانی.
- `operation_id` TEXT NOT NULL برای correlation و idempotency.
- `reason_code` TEXT NULL.
- `safe_metadata_json` TEXT NULL با `json_valid`; فقط metadata غیرمحرمانه.
- `occurred_at` INTEGER NOT NULL.

قیود:

- FK به Source با `ON DELETE RESTRICT` و FK مرکب `(key_id, source_instance_id)` به Signing Keys؛ بدین‌ترتیب event نمی‌تواند Key متعلق به Source دیگری را ثبت کند. برای event بدون Key، `key_id` تهی می‌ماند.
- ایندکس `(source_instance_id, occurred_at)` و `(key_id, occurred_at)`.
- `event_dedupe_key` باید در لایه برنامه به‌صورت قطعی برای همان نتیجه عملیاتی ساخته شود و در D1 یکتا باشد؛ `operation_id` به‌تنهایی جایگزین این قید نیست.
- هر UPDATE و DELETE با Trigger رد شود.
- رخدادهای حداقلی: source_created, source_activated, source_suspended, source_resumed, source_quarantined, source_revoked, key_registered, challenge_verified, key_activated, key_rotated, key_verify_only, key_revoked, lease_key_pinned, source_provisioning_failed, key_provisioning_failed.
- هیچ private key، nonce خام، token، Secret، امضای محرمانه یا payload خام گزارش در metadata ذخیره نشود.

## ۷. اتصال آینده به quota_leases

برای Lease با `reporting_mode='data_plane_stream'` در آینده لازم است:

- `source_instance_id` موجود و غیرتهی باشد.
- `signing_key_id` و `signing_key_version` جدید و غیرتهی باشند.
- FK مرکب `(signing_key_id, source_instance_id, signing_key_version)` به Signing Keys وجود داشته باشد.
- Source و Key در لحظه صدور Lease به‌ترتیب active باشند.
- Worker و Account متصل به Source با assignment انتخاب‌شده Lease مطابقت داشته باشند.
- کلید pin‌شده پس از صدور Lease immutable باشد.
- Batch و Final Watermark فقط با همان کلید pin‌شده Verify شوند؛ تغییر کلید، Lease جدید می‌خواهد.
- برای `quota_do_final` فیلدهای کلید Data Plane باید NULL بمانند و مسیر DO-final به کلید Worker وابسته نشود.

قید شرطی آینده باید دو mode را از هم جدا کند: Stream نیازمند Source و Signing Key؛ DO-final فاقد وابستگی به Signing Key. تا وقتی Migration 0009 و مسیر صدور Lease آگاهانه بازطراحی نشده‌اند، این قید نباید به‌صورت جزیره‌ای اضافه شود.

## ۸. ماتریس transition پیشنهادی

### Source

| از | به | مجاز؟ | شرط |
|---|---|---|---|
| provisioning | active | بله | association مجاز، کلید فعال و challenge موفق |
| provisioning | quarantined | بله | خطا یا شواهد ناسازگار |
| provisioning | revoked | بله | لغو قطعی Provisioning |
| active | suspended | بله | اقدام مجاز و event ممیزی |
| active | quarantined | بله | mismatch، compromise یا خطای integrity |
| active | revoked | بله | ابطال اضطراری |
| suspended | active | بله | رفع علت و بازبینی مجدد؛ کلید revoked نباشد |
| suspended | quarantined | بله | تشدید وضعیت |
| suspended | revoked | بله | ابطال |
| quarantined | active | مشروط | بررسی انسانی/عملیاتی و ثبت دلیل رفع قرنطینه |
| quarantined | suspended | مشروط | فقط پس از رفع علت و توقف امن |
| quarantined | revoked | بله | ابطال |
| revoked | هر وضعیت دیگر | خیر | terminal |

### Key

| از | به | مجاز؟ | شرط |
|---|---|---|---|
| pending | active | بله | Source مجاز، provisioning و challenge موفق |
| pending | revoked | بله | شکست یا لغو |
| active | verify_only | بله | Rotation اتمیک با کلید جدید active و verify_until |
| active | revoked | بله | رخداد امنیتی؛ فوری |
| verify_only | revoked | بله | رخداد امنیتی یا پایان نیاز Verify |
| verify_only | active | خیر | برای بازگشت، کلید تازه با version بالاتر بساز |
| revoked | هر وضعیت دیگر | خیر | terminal |

تغییر وضعیت Source یا Key باید در همان تراکنش با event ثبت شود. کلید active نباید پیش از فعال‌شدن کلید جایگزین در Rotation عادی حذف شود؛ تعویض کلید باید atomic باشد. Revocation اضطراری استثناست و پذیرش را فوراً متوقف می‌کند.

## ۹. الزامات SQLite/D1 برای Migration آینده

این موارد باید در Migration واقعی enforce شوند، نه فقط در application code:

- FKهای مرکب و `ON DELETE RESTRICT`.
- CHECKهای status، الگوریتم، طول BLOB، زمان‌ها و nullability.
- partial unique indexes برای یک Source عملیاتی به‌ازای Worker و یک Key active به‌ازای Source.
- Triggerهای immutable برای شناسه‌ها، مالکیت، public key، version و event history.
- Triggerهای transition برای Source/Key و ممنوعیت بازگشت از revoked.
- Triggerهای append-only برای Source Events و Challenge نهایی‌شده.
- FK مرکب Lease به Key و Trigger هویت Lease برای pin immutable.
- Migration باید روی SQLite مورد استفاده D1 اجرا و در migration chain کامل تست شود؛ از اتکا به قابلیت یا رفتار نامطمئن ALTER TABLE پرهیز شود.
- هیچ migration روی D1 واقعی اجرا نمی‌شود تا کاربر جداگانه اجازه دهد و محیط جدید و مستقل ایجاد شده باشد.

## ۱۰. قیود درج اولیه

درج مستقیم Source با وضعیت غیر از `provisioning`، Key با وضعیت غیر از `pending` یا Challenge با نتیجه غیر از `pending` باید در D1 رد شود؛ هیچ رکوردی نباید با وضعیت فعال/تأییدشده از لحظه درج وارد Registry شود.

## ۱۱. شکاف‌های تستی که پیش از DDL باید پوشش داده شوند

تست mock در PR22 تنها lifecycle رمزنگاری ساده را پوشش می‌دهد و جای تست D1 را نمی‌گیرد. موارد زیر هنوز لازم‌اند:

1. دو Source برای یک Worker در وضعیت عملیاتی هم‌زمان رد شوند؛ Source revoked تاریخی مانع Source جدید نشود.
2. Worker/Account mismatch از طریق FK مرکب رد شود.
3. دو Key active برای یک Source حتی در race رد شوند.
4. version تکراری برای یک Source رد شود؛ version پایین‌تر یا reuse شده مجاز نباشد.
5. public key با طول غیر ۳۲ بایت یا نوع غیر BLOB رد شود.
6. Source revoked و Key revoked terminal باشند.
7. Source suspended نتواند Lease جدید صادر کند، ولی گزارش Lease قدیمی فقط طبق cutoff و pin بررسی شود.
8. verify_only فقط برای Lease pin‌شده و پیش از verify_until پذیرفته شود؛ برای Lease جدید رد شود.
9. challenge منقضی، مصرف‌شده، متعلق به Source دیگر یا purpose دیگر رد شود.
10. دو مصرف هم‌زمان challenge فقط یک موفقیت داشته باشند.
11. شکست بین Verify و D1 batch هیچ Source/Key نیمه‌فعالی باقی نگذارد.
12. Rotation هم‌زمان با Lease issuance race-safe باشد: هر Lease دقیقاً به یک کلید معتبر pin شود.
13. Revocation در زمان Verify/settlement باعث پذیرش گزارش جدید نشود و رزرو را خودکار آزاد نکند.
14. UPDATE/DELETE روی Source Events رد شود.
15. Stream Lease به Signing Key نیاز داشته باشد، ولی DO-final Lease به آن وابسته نباشد.
16. Migration chain کامل و تمام تست‌های موجود بدون regression بگذرند.

## ۱۲. موانع خارج از دامنه این PR

- مدل custody در PR21 هنوز فقط یک تصمیم مستنداتی است؛ PR22 فقط mock را آزمایش کرده است. دوام Secret در Cloudflare واقعی اثبات نشده است.
- challenge possession، مالکیت واقعی Cloudflare Account/Worker را ثابت نمی‌کند. روش authenticated association و least-privilege Provisioner باید مستقل تأیید شود.
- Producer واقعی، Stream Lease issuance، Ed25519 Usage Ingestion و Final Watermark هنوز به این Registry متصل نشده‌اند.
- تا تکمیل این موارد، هیچ گزارش مصرف Stream نباید مبنای تسویه قطعی یا آزادسازی رزرو شود.
- هر آزمایش Cloudflare واقعی نیازمند تأیید صریح جداگانه کاربر و منابع آزمایشی کاملاً تازه است.

## ۱۳. مرز تغییر

این PR فقط همین سند طراحی را اضافه می‌کند. هیچ DDL، Migration، Trigger، کد Runtime، تست اجرایی، Secret، Binding، API Token، Worker، Account، D1/DO resource یا deployment ایجاد یا تغییر نمی‌دهد. PR به‌صورت Draft و باز باقی می‌ماند و ادغام نمی‌شود.
