# طراحی Registry هویت Data Plane و کلیدهای Ed25519

**وضعیت:** طراحی پیشنهادی برای بازبینی؛ نه DDL اجرایی، نه Migration و نه Provisioning.  
**وابستگی:** PR19 — قرارداد هویت و امضای Ed25519.  
**دامنه:** Source Instance، Registry کلید عمومی، چرخه عمر، اتصال به Worker/Account و pin شدن کلید در Lease.  
**محدودیت:** هیچ جدول، Trigger، Secret، Binding، Worker، Account یا منبع Cloudflare تغییر نمی‌کند.

## ۱. یافته‌های پایه از Schema فعلی

Schema فعلی رابطه داخلی زیر را دارد:

- `cloudflare_accounts.id`: شناسه داخلی Account در VIRAN.
- `workers.id` و `workers.account_id`: Worker به Account داخلی متصل است؛ قید مرکب `UNIQUE(id, account_id)` وجود دارد.
- `worker_assignments`: Assignment به Worker و Account مشخص متصل است.
- `quota_leases`: از قبل `source_instance_id`، `session_id` و `measurement_epoch` را برای مسیر Stream دارد.
- Lease فعلی ستون pin کلید امضا ندارد.
- Migration 0009 در حال حاضر درج Lease جدید را به `quota_do_final` محدود می‌کند؛ بنابراین مسیر صدور Stream Lease هنوز فعال نیست.

نتیجه: Registry باید به شناسه‌های داخلی Account و Worker متصل شود، نه به مقادیری که Producer در payload ادعا می‌کند. افزودن Registry به‌تنهایی مسیر صدور Stream Lease یا Data Plane Producer را ایجاد نمی‌کند.

## ۲. تعریف Source Instance

در نسخه اول، Source Instance نماینده **یک سرویس Worker ثبت‌شده در VIRAN** است؛ نه یک isolate، درخواست، اتصال مشتری یا هر اجرای کوتاه‌عمر.

- هر Worker ثبت‌شده حداکثر یک Source Instance فعال دارد.
- تمام isolateهای همان سرویس Worker از هویت همان Source استفاده می‌کنند؛ کلید مشترک بین Workerهای مستقل یا Accountهای مستقل ممنوع است.
- انتشار نسخه جدید کد روی همان سرویس، به‌خودی‌خود Source ID جدید نمی‌سازد؛ تغییر مالکیت، انتقال به Account دیگر، جایگزینی سرویس یا رخداد امنیتی می‌تواند نیازمند Source جدید باشد.
- Failover به Worker دیگر یعنی Source Instance دیگر؛ هویت و کلید Worker قبلی به Worker جایگزین منتقل نمی‌شود.
- شناسه Source تصادفی، opaque، غیرقابل‌حدس و پس از ابطال غیرقابل‌استفاده مجدد است.

این تعریف، هویت منطقی سرویس را از شناسه نسخه Deployment و isolate جدا می‌کند. اگر در آینده چند سرویس Worker یک Source را به اشتراک بگذارند، آن مدل به قرارداد خوشه‌ای مستقل و مدیریت کلید جداگانه نیاز دارد و در نسخه اول مجاز نیست.

## ۳. جدول پیشنهادی Source Registry

نام پیشنهادی: `data_plane_source_instances`.

| فیلد | الزام و معنا |
|---|---|
| `source_instance_id` | کلید اصلی؛ شناسه opaque و immutable |
| `account_id` | FK به `cloudflare_accounts.id`؛ شناسه داخلی VIRAN |
| `worker_id` | FK مرکب به `workers(id, account_id)` |
| `status` | `provisioning`, `active`, `suspended`, `revoked`, `quarantined` |
| `created_at` | زمان ایجاد در Control Plane |
| `activated_at` | زمان فعال‌شدن پس از اثبات اتصال و ثبت کلید |
| `updated_at` | آخرین تغییر وضعیت |
| `revoked_at` | زمان ابطال نهایی، در صورت وقوع |
| `status_reason_code` | کد دلیل کنترل‌شده؛ بدون Secret یا داده حساس |

### قیود و ایندکس‌ها

1. FK مرکب `(worker_id, account_id)` باید به `workers(id, account_id)` متصل شود تا Source نتواند Worker متعلق به Account دیگری را ادعا کند.
2. یک Worker حداکثر یک Source با وضعیت‌های عملیاتی `provisioning/active/suspended/quarantined` داشته باشد؛ رکورد revoked تاریخی باقی می‌ماند.
3. `source_instance_id`، `worker_id` و `account_id` پس از ایجاد immutable باشند.
4. حذف فیزیکی Source ممنوع؛ تاریخچه باید append-only قابل ممیزی بماند.
5. ایجاد Source جدید برای Worker فقط پس از تعیین تکلیف Source قبلی و ثبت دلیل مجاز است.
6. Source فقط وقتی `active` می‌شود که Worker و Account در VIRAN مجاز باشند، کلید عمومی ثبت شده باشد و مرحله Provisioning امن موفق شده باشد.

### معنای وضعیت‌ها

- `provisioning`: رکورد ساخته شده، اما هنوز مجاز به صدور Lease یا پذیرش گزارش نیست.
- `active`: مجاز به صدور Lease جدید و گزارش برای Leaseهای pin‌شده.
- `suspended`: صدور Lease جدید ممنوع؛ گزارش‌های Leaseهای قبلی فقط طبق کلید pin‌شده و cutoff می‌توانند بررسی شوند.
- `revoked`: رد فوری گزارش‌های جدید؛ Leaseهای وابسته uncertain/quarantined و رزرو آن‌ها held می‌ماند.
- `quarantined`: توقف پذیرش خودکار تا بررسی اپراتوری؛ رزرو آزاد نمی‌شود.

تغییر وضعیت باید با actor، زمان، دلیل و شناسه عملیات در Audit ثبت شود. این سند وضعیت‌های پیشنهادی را تعریف می‌کند؛ ماتریس transition نهایی باید پیش از DDL تصویب شود.

## ۴. جدول پیشنهادی Public Key Registry

نام پیشنهادی: `data_plane_signing_keys`.

| فیلد | الزام و معنا |
|---|---|
| `key_id` | شناسه opaque و immutable هر رکورد کلید |
| `source_instance_id` | FK به Source مالک |
| `key_version` | عدد صحیح افزایشی و یکتا برای هر Source |
| `algorithm` | فقط مقدار ثابت `Ed25519` |
| `public_key_raw` | دقیقاً ۳۲ بایت؛ ترجیح ذخیره BLOB در D1 |
| `status` | `pending`, `active`, `verify_only`, `revoked` |
| `created_at` | زمان ثبت |
| `activated_at` | زمان فعال‌شدن پس از اثبات مالکیت |
| `verify_until` | پایان مجاز Verify؛ برای نسخه قبلی در صورت تعیین |
| `revoked_at` | زمان ابطال فوری |

### قیود و قواعد

1. `UNIQUE(source_instance_id, key_version)`.
2. `UNIQUE(key_id, source_instance_id, key_version)` برای FK مرکب Lease.
3. فقط یک کلید `active` برای هر Source مجاز است؛ ایندکس یکتای جزئی این قاعده را enforce کند.
4. چند کلید `verify_only` برای Leaseهای قدیمی مجاز است.
5. `public_key_raw` باید BLOB با طول دقیق ۳۲ بایت باشد؛ Base64 و BLOB هم‌زمان در DDL مجاز نیستند.
6. الگوریتم از سمت سرور ثابت است؛ مقدار ورودی فرستنده الگوریتم را انتخاب نمی‌کند.
7. کلید عمومی و هویت مالک پس از ایجاد immutable هستند؛ تعویض کلید یعنی رکورد جدید با نسخه بالاتر.
8. حذف فیزیکی کلید ممنوع؛ ابطال با تغییر وضعیت و ثبت Audit انجام می‌شود.
9. کلید `revoked` حتی برای Leaseهای قبلی قابل Verify نیست؛ Lease متأثر به رسیدگی می‌رود و رزرو آزاد نمی‌شود.

## ۵. اتصال Registry به Lease

در زمان صدور Stream Lease، این مقادیر باید در همان تراکنش pin شوند:

- `source_instance_id` — هم‌اکنون در Lease وجود دارد.
- `signing_key_id` — ستون پیشنهادی جدید.
- `signing_key_version` — ستون پیشنهادی جدید.

قواعد:

1. کلید باید در لحظه صدور Lease وضعیت `active` داشته باشد.
2. Source باید `active` و Worker/Account متناظر مجاز باشند.
3. Lease به همان `key_id + key_version` متصل می‌شود؛ جایگزینی خودکار با کلید جدید ممنوع است.
4. Batch و Final Watermark باید هر دو با همان کلید pin‌شده Verify شوند.
5. پس از Rotation، Leaseهای قدیمی می‌توانند با کلید `verify_only` خودشان تا cutoff بررسی شوند.
6. Leaseهای `quota_do_final` به این کلید Data Plane وابسته نیستند و نباید بی‌دلیل مجبور به داشتن Source/Signing Key شوند.

### قیود DDL موردنیاز

- FK مرکب از `(signing_key_id, source_instance_id, signing_key_version)` به Registry.
- قید شرطی: برای `data_plane_stream` هر سه مقدار اجباری؛ برای `quota_do_final` تهی.
- Trigger هویت Lease باید ستون‌های کلید را نیز immutable کند.
- تغییر کلید pin‌شده فقط با ایجاد Lease جدید مجاز است، نه UPDATE Lease موجود.

این‌ها طرح قیود هستند؛ تا تعیین دقیق SQLite/D1 ALTER strategy و مسیر صدور Stream Lease، Migration نوشته نمی‌شود.

## ۶. Provisioning و اثبات مالکیت — مانع اصلی پیش از DDL عملیاتی

اثبات امضای challenge فقط مالکیت private key متناظر را نشان می‌دهد؛ به‌تنهایی ثابت نمی‌کند کلید به Worker یا Cloudflare Account ادعاشده تعلق دارد.

برای فعال‌سازی Source هر دو شرط مستقل لازم است:

1. **مجوز Control Plane:** actor یا عملیات مدیریتی مجاز، Source را به Worker و Account داخلی مشخص متصل کند؛ این رابطه از payload Producer گرفته نمی‌شود.
2. **اثبات کلید:** public key ارائه‌شده با challenge یک‌بارمصرف و کوتاه‌عمر امضا شود و امضا Verify گردد.

رکورد challenge باید به Source، Key ID، نسخه قرارداد، nonce، هدف عملیات، زمان انقضا و یک‌بارمصرف‌بودن مقید باشد. فقط Hash nonce در D1 ذخیره شود؛ nonce خام در log یا audit ثبت نشود.

### مسئله Custody کلید خصوصی هنوز حل نشده است

دو مسیر ممکن وجود دارد و هیچ‌کدام هنوز انتخاب نشده‌اند:

- **Provisioner-generated:** فرایند Provisioning کلید را تولید و private key را از طریق API مدیریت Cloudflare به Secret همان Worker تزریق می‌کند. در این مدل private key موقتاً از حافظه Provisioner عبور می‌کند؛ بنابراین عبارت «private key هرگز وارد Control Plane نمی‌شود» قابل ادعا نیست. باید عدم‌ثبت، عدم‌لاگ، پاک‌سازی حافظه تا حد ممکن و محدودیت دسترسی ثابت شود.
- **Worker-generated:** خود Worker جفت‌کلید را تولید می‌کند. اما باید روش امن و پایدار نگهداری private key بین restart/deployment و بازیابی آن مشخص شود. Web Crypto موفق در PR18 به‌تنهایی دوام یا قابلیت ذخیره امن CryptoKey/PKCS#8 را اثبات نکرده است.

تا انتخاب و تست یکی از این مدل‌ها، Source نباید از `provisioning` به `active` برود. ذخیره private key خام در D1، DO state یا Log راه‌حل مجاز نیست. استفاده از DO یا Secret Store برای نگهداری کلید نیز نیازمند بررسی threat model و قابلیت واقعی پلتفرم است.

## ۷. Rotation و Revocation

### Rotation عادی

1. کلید جدید با نسخه بالاتر در وضعیت `pending` ثبت می‌شود.
2. مالکیت کلید و Provisioning مقصد تأیید می‌شود.
3. در تراکنش کنترل‌شده، کلید جدید `active` و کلید قبلی `verify_only` می‌شود.
4. Leaseهای جدید فقط نسخه جدید را pin می‌کنند.
5. Leaseهای قبلی فقط با نسخه pin‌شده خودشان و تا cutoff مجاز Verify می‌شوند.
6. کلید قبلی پس از پایان تمام Leaseهای وابسته و دوره نگهداری Audit از Verify خارج می‌شود؛ حذف رکورد انجام نمی‌شود.

### Revocation اضطراری

- کلید فوراً `revoked` می‌شود.
- همه پیام‌های جدید با آن رد می‌شوند؛ حتی اگر Lease قدیمی آن را pin کرده باشد.
- Leaseهای وابسته uncertain/quarantined می‌شوند.
- رزرو تا reconciliation معتبر held می‌ماند.
- دلیل، actor، زمان، تعداد Leaseهای متأثر و عملیات بازیابی Audit می‌شود.

## ۸. Audit و شواهد

رویدادهای زیر باید append-only ثبت شوند:

- Source created / activated / suspended / resumed / revoked / quarantined.
- Key registered / proof-of-possession verified / activated / rotated / verify-only / revoked.
- Lease key pinned.
- Provisioning success/failure و تغییر Account/Worker association.

Audit نباید private key، bootstrap token، nonce خام، signature secret یا payload حساس را ذخیره کند. برای هر رخداد باید شناسه actor، شناسه عملیات، زمان، Source/Key ID و کد دلیل موجود باشد.

## ۹. ترتیب پیاده‌سازی پس از تصویب

1. تصویب تعریف Source Instance و lifecycle.
2. انتخاب و تست مدل private-key custody؛ این دروازه پیش از فعال‌سازی Registry است.
3. تصویب مدل authenticated Account/Worker association و Provisioning challenge.
4. نوشتن DDL منبع و کلید با FKهای مرکب، ایندکس‌ها و Triggerهای immutable.
5. تست migration chain، transitionهای وضعیت، concurrency و uniqueness.
6. افزودن pin کلید به مسیر واقعی صدور Stream Lease؛ این مسیر اکنون در مخزن موجود نیست و Migration 0009 آن را رد می‌کند.
7. فقط پس از وجود Producer واقعی، اتصال Verify به Usage Batch و Final Watermark.
8. تست Rotation، Revocation، Replay، Source mismatch، Key mismatch، D1 failure و raceها.

## ۱۰. مرز این سند

- فقط طراحی مستنداتی است.
- هیچ Migration، DDL، Trigger، endpoint، Runtime یا تست اجرایی اضافه نمی‌کند.
- هیچ private/public key واقعی تولید یا ذخیره نمی‌شود.
- هیچ Secret، Binding، Worker، Account یا منبع Cloudflare تغییر نمی‌کند.
- هیچ Deploy یا Provisioning واقعی انجام نمی‌شود.
- تا تکمیل Producer واقعی، گزارش مصرف و Final Watermark اثبات‌شده نیستند و release خودکار Stream مجاز نیست.
