# قرارداد پیشنهادی چرخه عمر اتصال و انتساب ظرفیت به Assignment

**وضعیت:** پیشنهاد معماری برای بازبینی؛ هنوز پیاده‌سازی یا تصویب نهایی نشده است.  
**مبنای ممیزی:** PRهای ۱۱ و ۱۲ و کد موجود در SHA ممیزی‌شده.

## ۱. مسئله‌ای که باید حل شود

کد فعلی دو حوزه جدا دارد:

- Quota Ledger نشست و Byte Grant را برای سهمیه بایت نگه می‌دارد و هویت `assignmentId`، `workerId`، `sourceInstanceId` و `measurementEpoch` را می‌شناسد.
- WebSocket/TCP bridge پایان Relay را در اجرای زنده تشخیص می‌دهد، اما خود Bridge شناسه Assignment یا API پایدار برای ثبت lifecycle ندارد.

این دو مفهوم نباید یکی فرض شوند. «نشست سهمیه» واحد حسابداری مصرف است؛ «اتصال زنده» واحد شمارش ظرفیت هم‌زمان است. ممکن است Relay بسته شده باشد ولی Byte Grant هنوز برای گزارش مصرف در وضعیت uncertain بماند. بنابراین وضعیت اتصال باید مستقل از وضعیت Quota Session نگهداری شود.

## ۲. تصمیم معماری پیشنهادی

### ۲.۱ هماهنگ‌کننده اتصال در سطح Worker

یک Durable Object مستقل با هویت پایدار Worker پیشنهاد می‌شود؛ همه اتصال‌های آن Worker، مستقل از Subscription و Assignment، از همان هماهنگ‌کننده عبور کنند.

علت انتخاب scope:
- شمارش ظرفیت هم‌زمان Worker باید اتصال‌های همه Assignmentها و Subscriptionهای آن Worker را در یک دامنه اتمیک ببیند.
- یک هماهنگ‌کننده به‌ازای هر Subscription نمی‌تواند سقف مشترک Worker را بدون تراکنش توزیع‌شده تضمین کند.
- شمارش محلی در حافظه هر isolate یا Worker instance بین instanceها هماهنگ نیست و برای ظرفیت رزروپذیر کافی نیست.

این پیشنهاد به معنی ساخت یا فعال‌سازی Durable Object جدید در Cloudflare نیست؛ قبل از پیاده‌سازی، باید هزینه/محدودیت‌های عملیاتی و مدل نام‌گذاری DO در محیط آزمایشی بررسی شود.

### ۲.۲ جداسازی مسئولیت‌ها

| جزء | مسئولیت |
|---|---|
| Connection Coordinator DO (به‌ازای Worker) | ظرفیت هم‌زمان Worker، شناسه اتصال، lease، fencing، وضعیت اتصال و dedupe lifecycle |
| Quota Ledger | سقف بایت Subscription، Byte Grant، گزارش مصرف و تسویه upload + download |
| Relay | انتقال TCP/WebSocket؛ گزارش قطعی شروع/پایان به هماهنگ‌کننده |
| Reconciler | بررسی اتصال‌های pending/uncertain و وضعیت‌های منقضی؛ بدون آزادسازی حدسی |
| D1 Capacity accounting | فقط پس از اثبات قرارداد منبع، ثبت reservation/commitment در Pool؛ نه جایگزین شمارنده اتمیک مسیر admission |

Quota Ledger همچنان مرجع مصرف بایت است. Connection Coordinator مرجع وضعیت اتصال زنده است. هیچ‌کدام نباید وضعیت دیگری را از روی حدس بازسازی کند.

## ۳. هویت و کلیدهای idempotency

هر اتصال باید یک `connectionId` تصادفی و غیرقابل‌حدس داشته باشد که در retry همان admission حفظ شود.

هویت immutable اتصال:
- `connectionId`
- `workerId`
- `assignmentId`
- `subscriptionId`
- `quotaSessionId`
- `sourceInstanceId`
- `measurementEpoch`
- `createdAtMs`

هر lifecycle command علاوه بر connectionId باید `commandId` یکتا و `fencingToken` معتبر داشته باشد. retry با همان commandId و payload یکسان باید همان نتیجه را برگرداند؛ استفاده دوباره از شناسه با payload متفاوت باید conflict بدهد.

`sourceInstanceId` به‌تنهایی مجوز آزادسازی نیست. `measurementEpoch` و fencing token مانع اثرگذاری callback یا گزارش دیررس از نسل قبلی می‌شوند.

## ۴. ماشین حالت مستقل اتصال

حالت‌های پیشنهادی:

| حالت | معنا | در شمارش اشغال؟ |
|---|---|---|
| pending | slot رزرو شده؛ admission سهمیه یا handshake هنوز کامل نشده | بله، رزرو موقت |
| active | Relay مجاز و اتصال برقرار است | بله |
| closing | پایان Relay قطعی شده و تسویه/ثبت close در جریان است | تا ثبت close بله |
| uncertain | وضعیت پایان به علت قطع ناگهانی یا نبود تأیید قابل اثبات نیست | بله؛ قرنطینه ظرفیت |
| closed | پایان قطعی ثبت شده | خیر |
| revoked | دسترسی لغو شده و Relay باید متوقف شود | تا تأیید توقف یا پایان مهلت امن، بله |

وضعیت‌های terminal نباید با callback تکراری به حالت فعال برگردند. انتقال از uncertain به closed فقط با مدرک معتبر یا سیاست reconciliation دارای fencing و مهلت مشخص مجاز است.

نکته: حالت connection از وضعیت `QuotaSessionStatus` مستقل است؛ مثلاً connection می‌تواند `closed` باشد ولی quota session به‌علت Byte Grant تسویه‌نشده `uncertain` باقی بماند.

## ۵. پروتکل admission پیشنهادی

هیچ بایت کاربر نباید پیش از تکمیل admission و صدور مجوز Relay عبور کند.

1. ورودی VLESS، کاربر/credential و Assignment فعال را اعتبارسنجی می‌کند.
2. شناسه‌های connection و quota session ساخته یا از idempotency key بازیابی می‌شوند.
3. Connection Coordinator به‌صورت اتمیک slot را با وضعیت pending ثبت می‌کند. سقف عملیاتی نامعلوم، stale یا صفر باید admission جدید را fail-closed کند.
4. Quota Ledger عملیات اتمیک `admitQuotaSession` و اولین Byte Grant را برای Subscription انجام می‌دهد.
5. اگر Quota Ledger رد کرد، Coordinator با همان connectionId به‌صورت idempotent pending slot را آزاد/لغو می‌کند.
6. اگر quota admission موفق شد، Coordinator با fencing token معتبر اتصال را active می‌کند.
7. فقط پس از پاسخ موفق مرحله ۶، Relay اجازه انتقال payload می‌گیرد.

این فرایند بین دو Durable Object تراکنش اتمیک مشترک ندارد؛ بنابراین یک Saga با وضعیت pending و reconciliation لازم است. اگر اجرا پس از مرحله ۴ و قبل از مرحله ۶ قطع شود، slot نباید بی‌مدرک فعال تلقی شود یا فوراً آزاد شود. Reconciler باید با شناسه‌های ثابت، نتیجه Quota Ledger را بازیابی و سپس اتصال را فعال یا لغو کند.

## ۶. پروتکل close

1. Bridge در هر مسیر قطعی پایان، فقط یک درخواست close با commandId پایدار ارسال می‌کند.
2. Coordinator انتقال active به closing را ثبت می‌کند؛ callback تکراری همان نتیجه را می‌گیرد.
3. Quota Ledger جداگانه `closeQuotaSession` را اجرا می‌کند. Byte Grantهای تسویه‌نشده می‌توانند وضعیت uncertain بگیرند؛ این موضوع نباید اتصال بسته‌شده را دوباره active یا slot را دوباره اشغال کند.
4. پس از ثبت مدرک پایان Relay و تکمیل تغییر حالت Coordinator به closed، slot از شمارش اتصال زنده آزاد می‌شود.
5. گزارش‌های مصرف دیررس همچنان طبق lease و قواعد dedupe خود Quota Ledger تسویه می‌شوند؛ آزادسازی slot به معنی حذف یا بخشودگی مصرف نیست.

اگر Quota Ledger موقتاً در دسترس نبود، Coordinator می‌تواند پایان Relay را ثبت کند؛ اما وضعیت تسویه quota مستقل و قابل reconciliation باقی می‌ماند.

## ۷. قطع ناگهانی Worker و lease

callback پایان در crash یا قطع ناگهانی تضمین‌شده نیست. برای اتصال active باید lease تمدیدشونده و هویت source instance/epoch ثبت شود.

پیشنهاد سیاست:
- نبود تمدید lease، اتصال را ابتدا uncertain می‌کند؛ نه closed.
- در وضعیت uncertain، slot همچنان اشغال/قرنطینه است و ظرفیت جدید از آن استفاده نمی‌کند.
- آزادسازی پس از پایان lease به‌تنهایی کافی نیست؛ باید grace period، وضعیت source instance و fencing نسل قدیمی نیز بررسی شوند.
- در صورت نیاز، Relay باید با از دست‌دادن lease یا اعتبار fencing از ادامه انتقال payload منع شود.
- Reconciler نتیجه را با commandId و epoch idempotent ثبت می‌کند.
- lease و grace period عدد ثابت این سند نیستند و باید با آزمون runtime و الگوی قطع شبکه تعیین شوند.

هیچ گزارش قدیمی از source instance یا epoch قبلی نباید اتصال جدید با همان شناسه منطقی را ببندد یا ظرفیت آن را آزاد کند.

## ۸. مرز اتمیک بودن و خطر رقابت

Coordinator به‌ازای Worker تنها نقطه مجاز برای تغییر شمارنده اتصال آن Worker است. عملیات reserve/activate/close/revoke باید در یک تراکنش ذخیره‌سازی محلی و با قید یکتایی connectionId انجام شوند.

قیود منطقی:
- حداکثر یک رکورد connection برای هر connectionId.
- هر assignment و subscription در هر connection immutable.
- هر connection فقط یک slot اشغال‌شده دارد، فارغ از تعداد retryها.
- pending، active، closing و uncertain در occupied شمارش می‌شوند.
- closed فقط پس از مدرک پایان از occupied خارج می‌شود.
- شمارنده نباید صرفاً با increment/decrement بدون بازسازی از رکوردهای وضعیت‌دار نگهداری شود؛ invariant باید قابل بررسی باشد.
- سقف ظرفیت در همان تراکنش admission اعمال می‌شود تا دو درخواست هم‌زمان نتوانند آخرین slot را دوبار بگیرند.

D1 برای ledger و گزارش ممیزی مناسب است، اما مسیر admission نباید با خواندن و نوشتن غیراتمیک چند ردیف D1، جایگزین هماهنگ‌کننده serialized شود. اگر تصمیم نهایی به رزرو D1 نیز نیاز دارد، مرز تراکنش و ترتیب دو سیستم باید جداگانه طراحی شود.

## ۹. invariantهای پذیرش

1. مجموع pending + active + closing + uncertain + revoked-not-confirmed هرگز از سقف عملیاتی معتبر Worker بیشتر نشود.
2. retry یک admission، slot دوم ایجاد نکند.
3. commandId تکراری با payload یکسان بی‌اثر/همان پاسخ باشد؛ payload متفاوت conflict بدهد.
4. close تکراری slot را دوبار آزاد نکند.
5. close دیررس از epoch قدیمی، connection نسل جدید را تغییر ندهد.
6. crash بین هر دو مرحله Saga با reconciliation به وضعیت قطعی برسد؛ در ابهام ظرفیت آزاد نشود.
7. قطع Quota Ledger پس از پایان Relay مانع آزادسازی اتصال قطعی نشود و تسویه بایت را نیز حذف نکند.
8. revoke و close هم‌زمان به نتیجه نهایی بسته و قابل ممیزی برسند.
9. دو admission هم‌زمان برای آخرین slot، حداکثر یکی را بپذیرند.
10. شمارنده محاسبه‌شده از رکوردهای connection با مقدار عملیاتی گزارش‌شده برابر باشد؛ اختلاف، Pool را از پذیرش جدید خارج کند.

## ۱۰. تست‌های الزامی پیش از reservable شدن منبع

- رقابت N admission روی آخرین slot.
- retry هم‌زمان با connectionId یکسان.
- crash بعد از ثبت pending، بعد از quota admission و بعد از activate.
- close تکراری و close هم‌زمان با revoke.
- Byte Grant باز در زمان close و گزارش دیررس.
- source instance قدیمی در برابر epoch جدید.
- lease expiry، grace period و reconnect.
- Coordinator restart و بازسازی شمارنده از storage.
- quota DO و connection DO با تأخیر/خطای موقت.
- load/stress test با تعداد اتصال و churn واقعی.
- بررسی رفتار وقتی operational_limit برابر NULL یا stale است.

تا زمانی که این تست‌ها و منبع ظرفیت معتبر انجام نشده‌اند، `concurrent_session_slots` فقط candidate/telemetry می‌ماند.

## ۱۱. تصمیم‌های باز برای بازبینی پیش از پیاده‌سازی

1. آیا scope هماهنگ‌کننده برای MVP دقیقاً یک DO به‌ازای Worker باشد؟ پیشنهاد این سند: بله، برای شمارش اتمیک همه Assignmentهای آن Worker.
2. سیاست revoke: آیا ظرفیت تا تأیید بسته‌شدن Relay اشغال بماند؟ پیشنهاد: بله، مگر پس از grace/fencing امن.
3. آیا برای slotهای pending یک مهلت کوتاه جدا از lease اتصال active تعریف شود؟ پیشنهاد: بله؛ مقدار باید از تست به دست آید.
4. آیا ظرفیت سیاستی `assignment_commitment_slots` جدا از اتصال زنده نگه داشته شود؟ پیشنهاد: بله؛ دو منبع متفاوت و غیرقابل‌جایگزینی‌اند.
5. آیا D1 capacity reservation در MVP قبل از اولین اتصال لازم است؟ پاسخ وابسته به تصمیم نهایی Registry و مدل ظرفیت است؛ این سند آن را فرض نمی‌کند.

## ۱۲. محدوده و ایمنی

- این سند فقط پیشنهاد معماری است.
- هیچ runtime code، migration، binding، secret، Worker، Durable Object namespace، route، webhook، cron یا deployment تغییر نکرده است.
- هیچ ظرفیت عددی یا منبع فنی Cloudflare از روی quota، heartbeat، صف Relay یا تعداد نشست سهمیه استنتاج نشده است.
- همه PRها Draft و ادغام‌نشده باقی می‌مانند تا تأیید صریح جداگانه.
