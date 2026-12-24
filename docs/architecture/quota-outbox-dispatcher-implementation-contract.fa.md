# قرارداد پیاده‌سازی Quota Outbox Dispatcher

**وضعیت:** پیاده‌سازی مرحله‌ای در PRهای 10 تا 12؛ هنوز برای فعال‌سازی Scheduler کامل و تأیید نشده است.  
**مبنا:** زنجیره Migration تا 0022 در شاخه‌های PR؛ هیچ Migration روی D1 واقعی اجرا نشده است.  
**دامنه:** تحویل رویدادهای Durable Object سهمیه به D1 با حفظ ترتیب، idempotency و ACK امن.  
**محدودیت:** این قرارداد، وضعیت طراحی/پذیرش را مشخص می‌کند؛ موفقیت CI به‌تنهایی به معنی تکمیل همه 22 معیار پذیرش نیست.

## 1. گیت‌های الزامی

Dispatcher نباید صرفاً با خواندن Outbox و چند INSERT ساخته شود. سه شرط لازم است:

1. برای هر Ledger در هر لحظه فقط یک مصرف‌کننده مجاز به پردازش ترتیبی باشد.
2. همه رویدادها، از جمله رویدادهای صرفاً ممیزی، در D1 دارای disposition پایدار باشند.
3. اثر دامنه‌ای و Inbox identity هر رویداد در یک D1 batch اتمیک ثبت شود؛ ACK در DO فقط بعد از نتیجه قطعی commit انجام شود.

جدول quota_event_inbox فعلی فقط چهار رویداد حسابداری را می‌پذیرد: quota.grant.issued، quota.grant.settled، quota.grant.uncertain و quota.ledger.revoked. رویدادهای ledger.created، session.opened و session.closed نباید حذف، ACK خاموش یا به یکی از چهار نوع حسابداری تبدیل شوند.

Payloadهای legacy نسخه 0 و 1 snapshot هستند و هویت کافی Grant/Lease را تضمین نمی‌کنند؛ بنابراین نباید خودکار به رویداد دامنه‌ای جدید تبدیل شوند.

## 2. هویت و نگاشت

- یک DO برای هر Subscription با نام قطعی subscription:<subscription_id> ساخته می‌شود.
- ledger_id در D1 باید شناسه پایدار همان DO باشد؛ event_id عددی به‌تنهایی شناسه سراسری نیست.
- event_id عددی Outbox فقط در محدوده همان Ledger یکتا است.
- کلید idempotency باید namespaced باشد: quota-ledger:<ledger_id>:event:<event_id>.
- detail.eventId رشته‌ای، فقط correlation/integrity token است و جایگزین event_id عددی Outbox نیست.
- Subscription داخل payload باید با Registry و state همان DO تطبیق داشته باشد.
- detail.eventType، ستون event_type در DO و نوع نرمال‌شده D1 باید با mapping صریح و allowlist تطبیق کنند.

### نگاشت نوع رویداد

| نوع DO | نوع Inbox D1 | رفتار |
|---|---|---|
| grant.issued | quota.grant.issued | ایجاد Lease و رزرو اتمیک |
| grant.settled | quota.grant.settled | تسویه نهایی Grant |
| grant.uncertain | quota.grant.uncertain | ثبت نامعلومی؛ رزرو حفظ شود |
| ledger.revoked | quota.ledger.revoked | ثبت لغو و تعیین تکلیف وضعیت |
| ledger.created | disposition ممیزی | بدون اثر مالی |
| session.opened | disposition ممیزی | بدون اثر مالی |
| session.admitted | quota.grant.issued | صدور Grant و رزرو اتمیک؛ این رویداد خودش Grant را حمل می‌کند و رویداد grant.issued جداگانه‌ای برای همان انتقال تولید نمی‌شود |
| session.closed | disposition ممیزی | بدون اثر مالی مستقل |

هر نوع ناشناخته، نوع مغایر با payload یا نوع ناسازگار با schema باید fail-closed شود.

## 3. قفل و ترتیب هر Ledger

مرتب‌سازی getPendingOutbox به‌تنهایی برای ترتیب کافی نیست؛ دو Worker/Scheduler می‌توانند هم‌زمان همان صفحه را بخوانند و رویداد دوم را زودتر اعمال کنند.

پیش از Dispatcher باید قفل D1 با این خصوصیات اضافه شود:

- یک claim فعال برای هر ledger_id.
- claim_token تصادفی و یکتا برای هر مالک.
- claimed_until با timestamp امن و TTL محدود.
- گرفتن claim با UPDATE شرطی/اتمیک؛ claim فعال دیگر قابل تصاحب نیست.
- claim منقضی‌شده قابل تصاحب مجدد است.
- تمدید و آزادسازی فقط با تطبیق claim_token مالک فعلی مجاز است.
- قفل در جدول مستقل یا Registry با هویت روشن نگهداری شود؛ وضعیت تجاری Subscription نیست.
- پس از گرفتن claim، فقط قدیمی‌ترین رویداد pending پردازش شود و تا تعیین تکلیف آن، رویداد بعدی اجرا نشود.
- ترتیب بین Ledgerهای متفاوت لازم نیست؛ ترتیب درون هر Ledger الزامی است.

اگر یک رویداد به conflict، quarantine، payload نامعتبر یا نتیجه مبهم برسد، پردازش همان Ledger متوقف می‌شود. Ledgerهای دیگر مستقل می‌توانند ادامه دهند.

## 4. Durable disposition برای همه رویدادها

Inbox فعلی فقط رویدادهای حسابداری را پوشش می‌دهد. یک جدول append-only برای disposition تمام Outbox eventها لازم است.

حداقل قرارداد مفهومی:
- ledger_id و event_id به‌عنوان کلید یکتا و canonical.
- subscription_id با FK.
- event_type و schema_version.
- idempotency_key و payload_hash.
- payload_json نسخه‌دار و canonical.
- disposition از نوع applied، audit_only یا quarantined.
- received_at، processed_at و rejection_code.
- هویت اصلی و payload پس از درج immutable.
- هیچ رکورد disposition قابل حذف یا بازنویسی نباشد.

برای چهار نوع حسابداری، Inbox فعلی همچنان مرجع پذیرش و guardهای دامنه‌ای است؛ disposition عمومی باید به Inbox با FK متصل شود یا در همان batch با آن ثبت شود. دو منبع مستقل با وضعیت‌های متناقض ساخته نشوند.

برای رویدادهای audit-only، درج disposition و نتیجه audit_only در یک D1 batch اتمیک انجام می‌شود و اثر مالی ندارد.

برای payloadهای legacy یا داده متعارض با Registry موجود، disposition برابر quarantined می‌شود؛ رویداد در DO pending می‌ماند تا بررسی/آرشیو کنترل‌شده. quarantine مجوز ACK خودکار نیست.\n\nاگر Registry برای ledger_id وجود نداشته باشد، درج در quota_event_dispositions به‌علت FK عمداً ممکن نیست. در این حالت باید شواهد خام در quota_dispatch_orphan_quarantine ثبت شود؛ این جدول عمداً FK به Registry یا Subscription ندارد تا نبود/جعل هویت مانع ثبت شواهد نشود. کلید یکتای (ledger_id,event_id,payload_hash) اجازه می‌دهد payloadهای متعارض برای یک event حفظ شوند؛ رکوردها immutable و append-only هستند. claimed_subscription_id و detail_event_id صرفاً ادعای ورودی‌اند و هرگز هویت معتبر محسوب نمی‌شوند. این رویدادها ACK نمی‌شوند و هیچ اثر مالی یا Registry ایجاد نمی‌کنند.

## 5. پردازش رویدادهای حسابداری

### grant.issued و session.admitted
- هر دو نوع DO به نوع Inbox یعنی quota.grant.issued نرمال می‌شوند؛ session.admitted در پیاده‌سازی فعلی خودش رویداد صدور Grant است، نه رویداد ممیزی.
- فقط payload نسخه 2 با detail کامل پذیرفته شود.
- grantId و leaseId باید برابر باشند.
- Subscription باید در Registry و D1 موجود باشد.
- اگر وضعیت Subscription هنگام تحویل رویداد به `expired` تغییر کرده باشد، فقط projection یک Grant از قبل صادرشده مجاز است: `issuedAtMs < subscriptions.expires_at` و `expiresAtMs <= subscriptions.expires_at`. این استثنا برای Grant جدید، اشتراک `cancelled/suspended/exhausted` یا صدور پس از انقضا مجوز ایجاد نمی‌کند؛ Migration 0019 این مرز را در Trigger enforce می‌کند.
- Assignment و Worker باید با یکدیگر و Subscription منطبق باشند.
- Session/source/epoch کامل و پایدار باشند.
- issued/expires/cutoff اعداد صحیح امن باشند؛ cutoff دقیقاً expires + 600000 ms.
- درج Inbox، ایجاد Lease با reporting_mode='quota_do_final' و افزایش subscriptions.reserved_bytes در یک D1 batch اتمیک انجام شود.
- کلید idempotency Lease deterministic و namespaced باشد.
- retry همسان duplicate شود و رزرو را دوباره افزایش ندهد.
- settlement تا applied شدن issued همان Grant پردازش نشود.

### grant.settled
- تمام هویت‌های Subscription/Assignment/Worker/Session/source/epoch/Grant با Lease ثبت‌شده منطبق باشند.
- bytesUp و bytesDown اعداد صحیح امن و نامنفی باشند؛ جمع overflow نکند.
- reportedBytes برابر جمع دو مقدار و حداکثر برابر granted bytes باشد.
- observedAtMs، settledAtMs و received_at طبق cutoff و ترتیب زمانی Migration 0009 اعتبارسنجی شوند.
- فقط یک settlement برای هر Grant مجاز است.
- Inbox، settlement و اثرهای مصرف/آزادسازی رزرو در یک D1 batch اتمیک ثبت شوند.
- در تسویه جزئی، مصرف واقعی به used اضافه و کل reservation held همان Grant آزاد شود؛ بخش استفاده‌نشده در release ledger ثبت شود.
- retry یکسان duplicate است؛ reportId یا payload متفاوت برای Grant تسویه‌شده conflict است.

### grant.uncertain
- فقط وضعیت گزارش‌دهی به uncertain منتقل شود.
- مصرف صفر فرض نشود و هیچ رزروی آزاد نشود.
- تکرار idempotent باشد و transition معکوس ممنوع بماند.

### ledger.revoked
- هویت Subscription/DO تطبیق داده شود.
- رویداد aggregate جای رویدادهای per-grant uncertainty را نگیرد.
- هیچ reservation held ناشناخته‌ای به‌صورت کلی صفر نشود.
- disposition نهایی فقط پس از تعیین تکلیف رویدادهای Grant مربوطه اعمال شود.

## 6. Hash و تعارض

- Hash از serialization canonical و نسخه‌دار محاسبه شود؛ JSON.stringify روی object با ترتیب کلید نامطمئن قرارداد canonical نیست.
- همان ledger_id + event_id و همان hash با disposition قطعی: duplicate.
- همان هویت با hash متفاوت: conflict؛ رکورد اصلی overwrite نمی‌شود.
- همان idempotency key با event identity متفاوت: conflict.
- evidence تعارض در quota_event_conflicts یا جدول conflict عمومی append-only ثبت شود.
- ثبت evidence تعارض مستقل از batch حسابداری rollbackشده باشد؛ event هرگز ACK نشود.
- exception، timeout یا D1 result مبهم به معنی عدم ACK است.

## 7. پروتکل ACK

1. گرفتن claim اختصاصی Ledger.
2. خواندن محدود از قدیمی‌ترین pendingها؛ پردازش ترتیبی.
3. اعتبارسنجی envelope، event type، DO identity، schema version، subscription و payload.
4. ثبت disposition و اثر دامنه‌ای در یک D1 batch.
5. بررسی صریح موفقیت همه statementها و پاسخ نهایی D1.
6. فقط برای applied یا audit_only قطعی، فراخوانی markOutboxDelivered(eventId, deliveredAtMs).
7. اگر ACK مقدار false برگرداند، race/replay ثبت شود؛ اثر D1 تغییر نکند.
8. آزادسازی claim فقط با token مالک.

D1 commit موفق و شکست ACK باید با replay به duplicate قطعی منتهی شود. D1 timeout یا commit مبهم نباید ACK کند. اگر commit موفق بوده ولی پاسخ به Worker نرسیده، retry باید همان payload hash را پیدا کند و بدون اثر حسابداری دوم duplicate اعلام شود.

## 8. اجرای محدود و جداسازی خطا

- تعداد Ledgerها و رویدادهای هر اجرا سقف ثابت و محدود داشته باشد.
- برای هر Ledger یک claim مستقل؛ شکست یک Ledger نباید batch Ledgerهای دیگر را rollback کند.
- برای هر Ledger حداکثر یک event در هر لحظه اعمال شود.
- اجرای طولانی باید claim را تمدید کند یا پیش از انقضا متوقف شود.
- log فقط کد خطای امن/غیرحساس ثبت کند؛ payload، token، secret یا اطلاعات مشتری log نشود.
- Dispatcher در مرحله اول فقط از Scheduler داخلی قابل فراخوانی باشد؛ public route ایجاد نشود.
- نبود Binding یا Registry معتبر باید اجرا را بدون side effect متوقف کند.

## 9. تست‌های پذیرش اجباری

1. Grant issued باعث ساخت Lease و افزایش رزرو دقیقاً یک‌بار شود.
2. issued retry همسان duplicate باشد.
3. issued با hash متفاوت conflict شود و evidence باقی بماند.
4. settlement پیش از issued متوقف شود.
5. settlement کامل و جزئی، مصرف و آزادسازی رزرو را دقیقاً یک‌بار اعمال کند.
6. settled retry پس از شکست ACK duplicate شود و سپس ACK شود.
7. D1 failure پیش از commit باعث باقی‌ماندن event در DO شود.
8. D1 timeout مبهم هرگز ACK نشود.
9. دو Dispatcher هم‌زمان برای یک Ledger فقط یک claim بگیرند.
10. claim منقضی‌شده قابل بازیابی باشد؛ token قدیمی نتواند تمدید/آزاد کند.
11. رویداد دوم تا تعیین تکلیف اول پردازش نشود.
12. خطای یک Ledger مانع پردازش Ledger دیگر نشود.
13. رویدادهای audit-only disposition پایدار بگیرند و اثر مالی نداشته باشند.
14. legacy snapshot، event type ناشناخته و payload mismatch quarantine شوند و ACK نشوند.
15. forged ledger identity و subscription mismatch fail-closed شود.
16. grant.uncertain رزرو را آزاد نکند.
17. revoke aggregate نتواند رویدادهای per-grant یا رزروهای held را دور بزند.
18. canonical hash با تغییر ترتیب keyهای JSON متفاوت نشود.
19. conflict log append-only باشد.
20. D1 commit موفق + ACK failure + replay هیچ double-accounting ایجاد نکند.
21. Worker restart و DO restart، backlog را بدون گم‌شدن بازیابی کنند.
22. Deploy Guard همچنان deploy ناخواسته را مسدود کند.

## 9.1 وضعیت فعلی پیاده‌سازی و آزمون‌ها

وضعیت زیر مربوط به PR12 و commit فعلی آن است. «دارای آزمون CI» به معنی آزمون خودکار در محیط CI است؛ این وضعیت جایگزین آزمون عملیاتی روی Cloudflare واقعی نیست.

| معیار | وضعیت فعلی |
|---|---|
| 1. صدور Grant و رزرو یک‌باره | دارای آزمون projection اتمیک |
| 2. retry همسان صدور Grant | دارای پوشش replay پس از commit و جلوگیری از double-accounting |
| 3. تعارض hash و حفظ evidence | دارای آزمون تعارض و ثبت evidence |
| 4. توقف settlement تا صدور Grant | دارای fixture مستقل؛ تحویل settlement پیش از issued باعث defer می‌شود و هیچ Lease/Inbox/settlement یا ACK ایجاد نمی‌کند |
| 5. settlement کامل و جزئی | هر دو دارای آزمون؛ upload + download محاسبه و کل رزرو Grant آزاد می‌شود |
| 6. replay پس از شکست ACK | دارای آزمون شکست ACK و replay بدون double-accounting |
| 7. rollback در شکست D1 | دارای آزمون rollback اتمیک batch |
| 8. timeout مبهم D1 | دارای آزمون؛ در نتیجه مبهم ACK انجام نمی‌شود |
| 9. رقابت دو Dispatcher | دارای آزمون هم‌زمانی؛ فقط یک Claim موفق می‌شود |
| 10. انقضای Claim و fencing توکن قدیمی | دارای آزمون بازیابی Claim و رد تمدید/آزادسازی با توکن قدیمی |
| 11. مانع ترتیب رویدادها | دارای آزمون؛ رویداد بعدی پس از quarantine رویداد اول پردازش نمی‌شود |
| 12. جداسازی خطای Ledgerها | دارای آزمون؛ Ledger سالم مستقل ادامه می‌دهد |
| 13. رویدادهای audit-only | دارای آزمون disposition پایدار و ACK پس از commit |
| 14. legacy/unknown/malformed payload | آزمون اختصاصی برای legacy snapshot، malformed JSON، unknown event type و unknown-ledger quarantine اضافه شده است |
| 15. هویت جعلی Ledger و Subscription | forged subscription identity، forged DO identity و forged registry mapping هرکدام آزمون شده‌اند؛ تغییر هویت immutable در D1 نیز رد می‌شود |
| 16. حفظ رزرو در وضعیت uncertain | دارای آزمون |
| 17. revoke بدون آزادسازی رزرو held | دارای آزمون |
| 18. canonical hash مستقل از ترتیب کلیدها | دارای آزمون |
| 19. append-only بودن conflict evidence | دارای آزمون حفظ تعارض‌های متمایز و dedupe تعارض یکسان؛ trigger هویت Migration 0020 نیز آزمون شده است |
| 20. D1 commit + ACK failure + replay | دارای آزمون |
| 21. بازیابی پس از restart واقعی Worker و DO | بازیابی کامل state نرمال‌شده و Outbox پس از DO eviction در CI آزمون شده؛ restart مستقل Worker و آزمون عملیاتی Cloudflare هنوز انجام نشده است |
| 22. حفظ Deploy Guard | در CI جاری بررسی می‌شود |

این وضعیت فقط پوشش آزمون خودکار شاخه را نشان می‌دهد. DO eviction/recreation در شبیه‌ساز Workers با بازیابی state و ACK پوشش داده شده است؛ اما restart مستقل Worker، اجرای Scheduler در محیط کنترل‌شده و آزمون عملیاتی Cloudflare همچنان باز هستند. همچنین این PR هنوز به معنی فعال‌سازی Dispatcher نیست.

**CI آخرین commit:** [CI موفق](https://github.com/mfeyziaz-web/viran/actions/runs/49111318677) برای commit `2a89d2bdfadda36a7c68cc67f37e63e5d41bb85f`. Typecheck، زنجیره Migration، تست‌های Worker Runtime و Deploy Guard همگی موفق‌اند.

**گیت اجرایی:** تا تکمیل آزمون‌های restart و بازبینی نهایی وابستگی‌ها، Scheduler، public route، binding یا deploy فعال نشود.

## 10. ترتیب پیاده‌سازی

1. افزودن Migration جدید و additive برای قفل per-ledger و durable disposition؛ Migrationهای قبلی ویرایش نشوند.
2. تست SQLite روی زنجیره کامل 0001..0017 و Migration جدید.
3. پیاده‌سازی D1 event consumer با handlerهای جداگانه برای grant.issued/session.admitted، settled، uncertain، revoked و audit-only.
4. تست atomicity، replay، conflict و accounting با fixtures واقعی.
5. پیاده‌سازی Dispatcher محدود و ترتیبی روی Durable Object namespace.
6. تست رقابت دو Dispatcher، شکست ACK و بازیابی claim.
7. پس از موفقیت کامل CI، بازبینی وابستگی PRها؛ هیچ PR بدون اجازه صریح merge نمی‌شود.

## 11. محدودیت‌های حفظ‌شده

- این قرارداد به معنی فعال‌سازی Dispatcher یا public route نیست.
- هیچ binding، secret یا resource واقعی Cloudflare تغییر نمی‌کند.
- هیچ migration روی D1 واقعی اجرا نمی‌شود.
- هیچ deploy یا remote Wrangler اجرا نمی‌شود.
- Deploy Guard حذف یا تضعیف نمی‌شود.
- WireGuard خارج از این مرحله باقی می‌ماند.
