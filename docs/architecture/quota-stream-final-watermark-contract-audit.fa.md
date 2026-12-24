# ممیزی قرارداد Final Watermark برای Data Plane Stream

**وضعیت:** سند ممیزی و قرارداد پیشنهادی؛ هنوز Migration، endpoint، Producer یا منطق Runtime نیست.  
**شاخه:** `develop`  
**دامنه:** بستن قطعی یک Lease از نوع `data_plane_stream`، اثبات کامل بودن گزارش‌های متوالی و آزادسازی فقط رزرو باقی‌مانده.  
**محدودیت:** هیچ منبع Cloudflare، Binding، Secret، Worker، D1 یا DO در این مرحله تغییر نمی‌کند و Deploy انجام نمی‌شود.

## ۱. نتیجه ممیزی کد موجود

Migration `0009_quota_unified_reservation_v3.sql` جدول `quota_stream_finalizations` و Triggerهای اعتبارسنجی/اعمال آن را ایجاد کرده است. این ساختار پایه خوبی برای حسابداری نهایی دارد، اما به‌تنهایی قرارداد امنیتی و عملیاتی کامل نیست.

### مواردی که اکنون در SQL enforce می‌شوند

- هر Lease فقط یک Finalization می‌تواند داشته باشد: `UNIQUE(lease_id)`.
- Mode باید `data_plane_stream` و reporting state باید `pending` یا `uncertain` باشد.
- رزرو باید هنوز `held` باشد.
- هویت Subscription، Assignment، Worker، Session، Source Instance و Measurement Epoch با Lease تطبیق داده می‌شود.
- `observed_at` در بازه صدور تا پایان عملیاتی Lease و `received_at` پیش از Reporting Cutoff بررسی می‌شود.
- وجود Batchهای `received` یا `quarantined` مانع Finalization است.
- مجموع Upload و Download و مجموع گزارش‌شده با Batchهای `validated` و `accounting_applied=1` تطبیق داده می‌شود.
- توالی از صفر تا Final Sequence باید پیوسته باشد.
- پس از درج Finalization معتبر، Trigger در همان تراکنش رزرو باقی‌مانده را آزاد، Release را ثبت و Lease را نهایی می‌کند.
- برای جریان بدون Batch، مقدار قراردادی Final Sequence برابر `-1` است؛ برای جریان دارای Batch، توالی از `0` آغاز می‌شود.

### مواردی که هنوز پیاده‌سازی نشده‌اند

- هیچ Producer یا endpoint دریافت Watermark در Runtime وجود ندارد.
- امضای رمزنگاری‌شده در جدول ذخیره نمی‌شود؛ فقط `payload_hash` و `signature_key_version` وجود دارد.
- هیچ سرویس قابل اتکایی برای canonicalization، بررسی امضا، مدیریت نسخه کلید و جلوگیری از replay ساخته نشده است.
- مسیر مستقل و پایدار برای ثبت ورودی نامعتبر یا متناقض در Quarantine وجود ندارد.
- orchestration اتمیکِ «بررسی امضا، بررسی idempotency، درج Finalization و دریافت نتیجه» در سرویس وجود ندارد.
- سیاست رسیدگی دستی به Watermark مفقود، ناقص یا متناقض هنوز مشخص نشده است.

**نتیجه:** درج مستقیم در `quota_stream_finalizations` فقط پس از اعتبارسنجی کامل در یک مرز مورد اعتماد مجاز است. این جدول نباید به‌عنوان Inbox خام یا محل نگهداری هر Watermark دریافتی استفاده شود.

## ۲. مسئله مهم وضعیت Quarantine در Schema فعلی

جدول فعلی سه وضعیت `received`، `applied` و `quarantined` دارد؛ اما Trigger پیش از درج، هویت، زمان، جمع بایت‌ها و توالی را سخت‌گیرانه بررسی می‌کند و Trigger پس از درج، رکورد پذیرفته‌شده را فوراً به `applied` می‌برد.

در نتیجه:
- ورودی نامعتبر معمولاً اصلاً امکان درج در همین جدول را ندارد.
- وضعیت `quarantined` در این جدول برای ثبت شواهد ورودی ردشده، مسیر قابل استفاده‌ای نیست.
- اگر سرویس برای دور زدن Trigger، ابتدا ورودی نامعتبر را درج کند، خطر آزادسازی رزرو یا تغییر وضعیت حسابداری ایجاد می‌شود.

**پیشنهاد:** جدول Finalization فعلی فقط دفتر ثبت نهاییِ تأییدشده بماند. یک جدول Intake/Quarantine مستقل برای ورودی خام و شواهد رد لازم است. درج در آن جدول هیچ Trigger حسابداری و هیچ اثر روی رزرو نداشته باشد. نام پیشنهادی: `quota_stream_finalization_inbox` یا `quota_stream_finalization_conflicts`. انتخاب نهایی نام و DDL به مرحله جداگانه موکول است.

## ۳. قرارداد Envelope نسخه ۱

Watermark باید یک پیام مستقل، نسخه‌دار و مختص یک Lease باشد. فیلدهای پیشنهادی:

| فیلد | الزام | توضیح |
|---|---|---|
| `schemaVersion` | اجباری | عدد نسخه قرارداد؛ فعلاً ۱ |
| `eventType` | اجباری | مقدار ثابت `viran.stream.final-watermark.v1` |
| `leaseId` | اجباری | همان Lease که در آن Stream گزارش شده است |
| `subscriptionId` | اجباری | تطبیق با Lease |
| `assignmentId` | اجباری | تطبیق با Lease |
| `workerId` | اجباری | تطبیق با Lease |
| `sessionId` | اجباری | هویت Session ثابت |
| `sourceInstanceId` | اجباری | هویت منبع اندازه‌گیری |
| `measurementEpoch` | اجباری | جلوگیری از آمیختن دوره‌های اندازه‌گیری |
| `finalSequenceNumber` | اجباری | آخرین Sequence؛ برای جریان خالی فقط `-1` |
| `finalBytesUp` | اجباری | مجموع نهایی Upload |
| `finalBytesDown` | اجباری | مجموع نهایی Download |
| `observedAt` | اجباری | زمان بسته‌شدن اندازه‌گیری در Producer، نه زمان دریافت |
| `keyVersion` | اجباری | نسخه کلید امضا |
| `signature` | اجباری | امضای Envelope canonical |

`receivedAt` باید فقط توسط سرویس دریافت‌کننده و با ساعت سمت سرور ثبت شود؛ Producer حق تعیین یا عقب‌بردن آن را ندارد.

`finalReportedBytes` بهتر است در سرویس از جمع امن Upload و Download محاسبه شود، نه اینکه منبع مستقل حقیقت دیگری در پیام باشد. اگر برای سازگاری در Envelope ارسال شد، باید دقیقاً با جمع امن برابر باشد.

شناسه Watermark می‌تواند deterministic باشد: `stream-final:<leaseId>`. یکتایی نهایی همچنان در D1 با `UNIQUE(lease_id)` enforce می‌شود.

## ۴. امضا، Hash و مدیریت کلید

### قرارداد پیشنهادی

- نسخه اول می‌تواند با HMAC-SHA256 هماهنگ با مرز فعلی گزارش مصرف طراحی شود؛ انتخاب قطعی الگوریتم پس از بررسی مدل استقرار و مالکیت Secret انجام شود.
- کلید امضا باید فقط در Producer مورد اعتماد و سرویس اعتبارسنجی موجود باشد؛ هرگز در اپلیکیشن کاربر، لینک کانفیگ یا Telegram Bot قابل مشاهده قرار نگیرد.
- کلیدها versioned و قابل چرخش باشند. هر نسخه باید به یک کلید مشخص و وضعیت فعال/منقضی‌شده قابل ممیزی نگاشت شود.
- سرویس نباید در صورت ناشناخته بودن `keyVersion` به کلید پیش‌فرض یا نسخه دیگری fallback کند.
- امضا باید تمام فیلدهای هویتی و حسابداری Envelope را پوشش دهد؛ از جمله نوع رویداد، نسخه Schema، Lease/Subscription/Assignment/Worker، Session/Source/Epoch، Final Sequence، دو شمارنده و `observedAt`.
- `receivedAt` و اطلاعات داخلی D1 نباید در امضای Producer قرار بگیرند.
- امضا با مقایسه constant-time بررسی شود.
- `payload_hash` از نمایش canonical دقیق و نسخه‌دار Envelope محاسبه شود؛ Hash جای امضا را نمی‌گیرد و به‌تنهایی اصالت را ثابت نمی‌کند.
- ورودی با امضای نامعتبر، کلید ناشناخته یا نسخه پشتیبانی‌نشده نباید وارد جدول Finalization شود.

### Canonicalization

یک تابع canonicalization واحد باید در Producer و Verifier تعریف شود:
- UTF-8 و encoding ثابت.
- ترتیب کلیدها و قالب عددی ثابت.
- عدم پذیرش فیلد اضافی یا تکراری.
- شمارنده‌ها و timestampها عدد صحیح امن و نامنفی باشند.
- امضا روی یک دامنه مشخص با prefix نسخه‌دار انجام شود تا پیام در endpoint یا پروتکل دیگری قابل replay نباشد.

استفاده از JSON stringify معمولی بدون قرارداد canonical مستقل کافی نیست.

## ۵. قواعد اعتبارسنجی پیش از Finalization

سرویس باید همه موارد زیر را بررسی کند؛ Triggerهای D1 نیز باید قواعد حسابداری و هویت را دوباره enforce کنند:

1. ساختار و نسخه Envelope معتبر باشد.
2. امضا و نسخه کلید معتبر باشد.
3. Lease وجود داشته و `reporting_mode='data_plane_stream'` باشد.
4. `reporting_state` برابر `pending` یا `uncertain` و `reservation_state='held'` باشد.
5. Lease قبلاً Finalized یا Quarantined نشده باشد.
6. همه شناسه‌ها و Session/Source/Epoch دقیقاً با Lease برابر باشند.
7. `observedAt >= issued_at` و `observedAt <= COALESCE(closed_at, expires_at)` باشد.
8. زمان دریافت سمت سرور از `reporting_cutoff_at` عبور نکرده باشد.
9. Upload و Download هر دو عدد صحیح امن و نامنفی باشند؛ جمع آن‌ها نیز از `Number.MAX_SAFE_INTEGER` تجاوز نکند.
10. Final Sequence یا `-1` باشد و هیچ Batch حسابداری‌شده‌ای وجود نداشته باشد، یا عدد صحیح امن نامنفی باشد.
11. برای حالت دارای Batch، دقیقاً Sequenceهای صفر تا Final Sequence وجود داشته باشند؛ count، min و max با هم سازگار باشند.
12. هیچ Batch در وضعیت `received` یا `quarantined` برای همان Lease باقی نمانده باشد.
13. مجموع Upload، Download و کل بایت‌های Batchهای معتبر و اعمال‌شده دقیقاً با Watermark برابر باشد.
14. `consumed_reported_bytes` با مجموع نهایی تطبیق داشته باشد.
15. مجموع نهایی از Grant و مصرف مجاز Lease بیشتر نباشد.

گزارش‌های بعد از Cutoff یا دارای Sequence گمشده نباید با حدس یا timeout به صفر مصرف تبدیل شوند.

## ۶. Idempotency، Replay و تعارض

| وضعیت | پاسخ سرویس | اثر حسابداری |
|---|---|---|
| اولین Watermark معتبر | `accepted` | یک Finalization و یک Release اتمیک |
| تکرار دقیق همان Envelope و Hash | `duplicate` | هیچ تغییر جدید |
| همان Lease با Hash متفاوت | `conflict` و Quarantine | بدون تغییر رزرو یا مصرف |
| امضای نامعتبر | `rejected` و ثبت شواهد امن | بدون تغییر حسابداری |
| Lease/هویت اشتباه | `quarantined` | بدون آزادسازی |
| Sequence ناقص یا جمع ناسازگار | `quarantined` | رزرو حفظ شود |
| پس از Finalization، Batch جدید | رد قطعی | بدون تغییر حسابداری |
| دریافت پس از Cutoff | `rejected`/Quarantine | رزرو خودکار آزاد نشود |

برای duplicate، سرویس باید Finalization موجود را با Hash و هویت مقایسه کند. صرف وجود یک ردیف با همان Lease به معنی duplicate بودن پیام جدید نیست.

ثبت شواهد تعارض باید append-only باشد و نباید با rollback تراکنش اصلی از بین برود. هیچ ورودی متناقضی نباید رکورد Finalization معتبر قبلی را overwrite کند.

## ۷. ترتیب تراکنش و رقابت Batch با Watermark

### مسیر پیشنهادی

1. دریافت Body با سقف اندازه و schema strict.
2. ثبت زمان دریافت فقط در سمت سرور.
3. canonicalization و محاسبه Hash.
4. بررسی نسخه کلید و امضا.
5. خواندن Lease و بررسی اولیه هویت و وضعیت.
6. اجرای یک D1 batch اتمیک که:
   - idempotency و Finalization قبلی را بررسی کند؛
   - شروط نهایی را دوباره با وضعیت فعلی D1 کنترل کند؛
   - رکورد را در `quota_stream_finalizations` درج کند؛
   - Trigger موجود فقط با موفقیت کامل، رزرو باقیمانده را آزاد کند و Lease را finalized کند.
7. پاسخ `accepted` فقط پس از تأیید موفقیت تراکنش برگردد.

اگر Batch و Watermark هم‌زمان برسند، ترتیب commit باید تعیین‌کننده باشد:
- Batchی که قبل از Watermark ثبت و حسابداری شود در شمارش نهایی لحاظ می‌شود.
- Watermark فقط وقتی پذیرفته می‌شود که هیچ Batch pending/quarantined نباشد و تمام Sequenceهای اعلام‌شده حاضر باشند.
- پس از اعمال Watermark، Lease دیگر نباید Batch جدید بپذیرد.
- اگر Watermark زودتر commit شود و یک Batch بعداً برسد، Batch باید به‌علت finalized/released بودن Lease رد و برای بررسی ثبت شود؛ نباید دوباره رزرو یا مصرف بسازد.

Preflight سرویس به‌تنهایی کافی نیست؛ Triggerهای D1 باید آخرین مرجع کنترل باشند.

## ۸. اثر حسابداری نهایی

در صورت پذیرش Watermark، تنها اثر مجاز:

- ثبت Finalization immutable.
- آزادسازی دقیق `reservation_held_bytes` باقی‌مانده همان Lease.
- کاهش `subscriptions.reserved_bytes` به همان مقدار.
- ثبت یک رکورد append-only در `quota_reservation_releases`.
- تنظیم `reservation_held_bytes=0`، `reservation_state='released'` و `reporting_state='finalized'`.
- حفظ وضعیت عملیاتی Lease مانند `expired` یا `revoked`؛ Finalization نباید تاریخچه وضعیت دسترسی را بازنویسی کند.

Watermark نباید `used_bytes` را دوباره افزایش دهد؛ Batchهای قبلی قبلاً مصرف را اعمال کرده‌اند. Watermark فقط کامل بودن جریان را اثبات و رزرو استفاده‌نشده را آزاد می‌کند.

## ۹. سیاست خطا و رسیدگی دستی

- امضای نامعتبر، کلید ناشناخته، هویت نامنطبق، Hash متعارض، توالی ناقص و اختلاف شمارنده‌ها باید دلیل مشخص و قابل ممیزی داشته باشند.
- Quarantine نباید رزرو را آزاد کند یا Subscription را به حالت قابل فروش برگرداند.
- گزارش‌های ناقص باید در صف رسیدگی باقی بمانند؛ timeout به معنی مصرف صفر نیست.
- اصلاح دستی فقط با نقش مجاز و رویداد حسابداری مستقل، دلیل، شناسه اپراتور و audit trail انجام شود.
- هیچ عملیات دستی نباید رکورد امضاشده اولیه را ویرایش یا حذف کند.
- مدت نگهداری Quarantine و آستانه escalation هنوز نیازمند تصمیم محصولی است.

## ۱۰. تست‌های پذیرش پیش از هر Migration یا Runtime

1. Watermark معتبر با چند Batch متوالی.
2. Watermark معتبر برای Stream خالی با Final Sequence برابر `-1`.
3. هرکدام از Sequenceهای مفقود، تکراری و خارج از بازه.
4. اختلاف Upload، Download و مجموع کل.
5. جمع سرریزکننده Safe Integer.
6. امضای معتبر، نامعتبر، دستکاری هر فیلد و کلید ناشناخته.
7. Key rotation: نسخه جاری، نسخه قبلی مجاز و نسخه منقضی/لغوشده.
8. Envelope با فیلد اضافی، JSON غیرcanonical یا نسخه ناشناخته.
9. Replay دقیق: duplicate بدون Release دوم.
10. همان Lease با Hash متفاوت: conflict بدون تغییر حسابداری.
11. Watermark پس از cutoff و observedAt بعد از expiry/closure.
12. Leaseهای revoked/expired با observedAt پیش از closure.
13. Watermark برای Lease از نوع DO-final یا Legacy.
14. Batch pending یا quarantined هنگام رسیدن Watermark.
15. رقابت واقعی Batch و Watermark و اثبات تنها یک ترتیب commit معتبر.
16. شکست تراکنش قبل و بعد از Trigger و اثبات rollback کامل.
17. retry پس از commit و قطع پاسخ شبکه.
18. تلاش برای Batch پس از Finalization.
19. حفظ وضعیت عملیاتی revoked/expired پس از Finalization.
20. عدم تغییر `used_bytes` در اثر Watermark و آزادسازی دقیق رزرو باقی‌مانده.

تست‌ها باید روی زنجیره واقعی Migrationهای `0001..0009` و Worker Runtime اجرا شوند؛ تست SQL مستقل به‌تنهایی کافی نیست.

## ۱۱. تصمیم‌های باز پیش از پیاده‌سازی

- الگوریتم امضا: HMAC-SHA256 با Secret مشترک یا امضای نامتقارن.
- مالک Producer و محل امن نگهداری کلید.
- قالب دقیق canonicalization و دامنه امضا.
- مدل Key Version، چرخش و ابطال کلید.
- طراحی Inbox/Quarantine مستقل و retention آن.
- پاسخ HTTP/API برای duplicate، conflict و quarantine.
- سقف اندازه Envelope و محدودیت نرخ.
- SLA و escalation برای Watermark مفقود یا دیررس.

تا زمان تصویب این موارد، جدول موجود فقط زیرساخت SQL آزمایش‌شده محسوب می‌شود؛ مسیر نهایی گزارش مصرف عملیاتی نیست.
