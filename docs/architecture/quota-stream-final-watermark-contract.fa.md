# قرارداد Final Watermark برای بستن Stream و آزادسازی رزرو

**وضعیت:** طراحی معماری پیشنهادی؛ نیازمند تأیید پیش از تبدیل به Migration و کد اجرایی.  
**شاخه هدف:** `develop`  
**وابستگی:** `quota-lease-expiry-grace-reconciliation-state-machine.fa.md`  
**مرز:** فقط سند معماری؛ بدون تغییر کد، تست، Migration، Cloudflare یا Deploy.

## 1. هدف و تضمین موردنیاز

Final Watermark پیام پایانی Data Plane برای یک Stream مشخص است. این پیام اعلام می‌کند:
- آخرین شماره ترتیبی که برای Stream تولید شده چیست؛
- مجموع نهایی بایت‌های Upload و Download در همان نقطه اندازه‌گیری چقدر است؛
- این Stream دیگر رویداد مصرف جدید تولید نخواهد کرد؛
- کدام Lease، Session، Worker و measurement epoch بسته شده‌اند.

Watermark به‌تنهایی مجوز آزادسازی نیست. D1 فقط وقتی اجازه release دارد که امضای پیام معتبر باشد، هویت با Lease منطبق باشد، همه sequenceها تا watermark موجود باشند، مجموع batchها با شمارنده‌های نهایی برابر باشد، هیچ تعارض حل‌نشده‌ای وجود نداشته باشد و پیام در cutoff مجاز دریافت شده باشد.

**تضمین هدف:** اثر حسابداری idempotent و فقط یک‌بار؛ نه exactly-once در شبکه یا بین DO و D1.

## 2. مرجع تولید و مالکیت

1. Watermark را فقط همان Data Plane instance مورداعتماد تولید می‌کند که batchهای Stream را اندازه‌گیری و امضا می‌کند.
2. Bot، پنل، مشتری، Scheduler و D1 حق ساختن یا جعل watermark ندارند.
3. برای هر Lease دقیقاً یک ترکیب مالکیت معتبر وجود دارد:
   `lease_id + session_id + source_instance_id + measurement_epoch + reporting_mode`.
4. `reporting_mode` باید `data_plane_stream` باشد. Lease با `quota_do_final` این قرارداد را نمی‌پذیرد.
5. تعویض Worker یا ایجاد Session/epoch جدید، watermark قبلی را به هویت جدید منتقل نمی‌کند.
6. امضای معتبر فقط اصالت پیام را ثابت می‌کند؛ کامل بودن sequence و سازگاری شمارنده‌ها باید جداگانه در D1 بررسی شود.

## 3. قالب منطقی پیام

قالب زیر قرارداد معنایی است؛ نام فیلدها باید در پیاده‌سازی ثابت بماند. مقادیر بایتی به‌صورت رشته ده‌دهی unsigned منتقل می‌شوند تا تبدیل ناخواسته JSON به عدد اعشاری باعث از دست رفتن دقت نشود.

```json
{
  "schema_version": 1,
  "event_type": "usage.stream.finalized",
  "event_id": "uuid",
  "lease_id": "lease-id",
  "subscription_id": "subscription-id",
  "assignment_id": "assignment-id",
  "worker_id": "worker-id",
  "session_id": "session-id",
  "source_instance_id": "data-plane-instance-id",
  "measurement_epoch": "epoch-id",
  "reporting_mode": "data_plane_stream",
  "final_sequence_number": 184,
  "final_upload_bytes": "7340032",
  "final_download_bytes": "125829120",
  "final_observed_at": "2026-12-09T00:00:00.000Z",
  "closed_reason": "lease_expired",
  "key_id": "dp-key-2026-01",
  "signature_algorithm": "HMAC-SHA256",
  "signature": "base64url-signature"
}
```

این نمونه صرفاً نمایشی است؛ شناسه‌ها و مقادیر آن داده واقعی نیستند.

### قواعد فیلدها

- `schema_version`: نسخه قرارداد؛ نسخه ناشناخته رد و quarantine شود.
- `event_type`: مقدار ثابت `usage.stream.finalized`.
- `event_id`: شناسه یکتا و غیرقابل‌تغییر برای این پیام نهایی.
- شناسه‌های Lease/Subscription/Assignment/Worker/Session/Source/Epoch: باید دقیقاً با هویت ذخیره‌شده برای Lease منطبق باشند.
- `final_sequence_number`: آخرین sequence تولیدشده؛ sequenceها از 1 شروع می‌شوند. برای Stream بدون هیچ batch، مقدار 0 مجاز است.
- `final_upload_bytes` و `final_download_bytes`: شمارنده‌های تجمعی نهایی در همان نقطه اندازه‌گیری batchها؛ رشته ده‌دهی بدون علامت، بدون ممیز، بدون جداکننده و بدون علامت مثبت.
- `final_observed_at`: زمان بسته‌شدن Stream در Data Plane، نه زمان دریافت در D1.
- `closed_reason`: یکی از مقادیر enum نسخه‌دار مانند `lease_expired`, `lease_revoked`, `session_closed`, `worker_failed`. مقدار ناشناخته قابل اعمال خودکار نیست.
- `key_id`: شناسه کلید امضا؛ کلید محرمانه هرگز در پیام قرار نمی‌گیرد.
- الگوریتم امضا در نسخه 1 ثابت است و نباید فرستنده بتواند الگوریتم ضعیف‌تری انتخاب کند. فیلد الگوریتم صرفاً برای تشخیص نسخه/اعتبارسنجی است، نه مذاکره آزاد الگوریتم.

## 4. قرارداد امضا و canonicalization

برای جلوگیری از امضای مبهم:
1. فیلد `signature` از ورودی امضا حذف شود.
2. کلیدها با ترتیب واژگانی ثابت، UTF-8 و serialization canonical مطابق یک پروفایل ثابت (پیشنهاد: JSON Canonicalization Scheme / RFC 8785) serialize شوند.
3. رشته‌های بایتی قبل از canonicalization همان رشته ده‌دهی باقی بمانند.
4. امضا با HMAC-SHA256 روی بایت‌های canonical payload محاسبه شود.
5. اعتبارسنجی فقط با `key_id` فعال و مجاز برای همان `source_instance_id` انجام شود.
6. مقایسه MAC به روش constant-time باشد.
7. کلیدها باید قابل چرخش باشند؛ کلید قدیمی تا پایان بیشترین cutoff تمام Leaseهای صادرشده با آن، به‌علاوه حاشیه عملیاتی مصوب، فقط برای verify نگه داشته شود.
8. کلید هر منبع نباید بین Workerهای مستقل یا مشتریان مشترک باشد. دسترسی به کلید و چرخش آن audit شود.

**نکته امنیتی:** اگر کلید HMAC در اختیار فرایندی باشد که خودش تحت کنترل مهاجم قرار گرفته، امضا دیگر مدرک قابل اتکایی نیست. حفاظت از کلید و جداسازی Data Plane از Bot/Panel شرط این طراحی است. اگر مدل تهدید نیازمند عدم‌قابلیت جعل حتی توسط یک Data Plane compromise شده باشد، امضای نامتقارن با کلید خصوصی محدود به instance و اعتبارسنجی کلید عمومی در Control Plane باید به‌عنوان ارتقای مستقل بررسی شود.

## 5. اعتبار زمانی و cutoff

D1 هنگام دریافت، `received_at` را با ساعت سمت سرور ثبت می‌کند؛ مقدار ارسالی فرستنده جایگزین آن نمی‌شود.

شرایط زمانی:
- `final_observed_at <= expires_at` برای پایان عادی Lease.
- `received_at <= reporting_cutoff_at`.
- زمان‌ها باید UTC و قالب RFC 3339 با دقت ثابت باشند.
- زمان نامعتبر، آینده غیرمجاز، یا ناسازگار با رویدادهای ثبت‌شده باعث quarantine می‌شود.
- `reporting_cutoff_at` همان مقدار snapshotشده در زمان صدور Lease است؛ تغییر تنظیمات جدید آن را تغییر نمی‌دهد.

Watermark دریافت‌شده بعد از cutoff حتی با امضای معتبر، در مسیر حسابداری خودکار پذیرفته نمی‌شود. برای آن فقط مسیر reconciliation اپراتوری با audit مستقل مجاز است.

## 6. تطبیق sequence و شمارنده‌ها در D1

برای Lease با `final_sequence_number = N`:

1. تمام batchهای پذیرفته‌شده باید متعلق به همان هویت کامل Stream باشند.
2. مجموعه sequenceها باید دقیقاً شامل اعداد 1 تا N باشد؛ تکرار همسان با idempotency duplicate است و تکرار با payload متفاوت conflict است.
3. هیچ batch با sequence بزرگ‌تر از N مجاز نیست.
4. مجموع `bytes_up` تمام batchهای 1 تا N باید دقیقاً با `final_upload_bytes` برابر باشد.
5. مجموع `bytes_down` تمام batchهای 1 تا N باید دقیقاً با `final_download_bytes` برابر باشد.
6. محاسبه مجموع باید بدون overflow و با رعایت سقف امن فعلی مدل quota انجام شود.
7. نقطه اندازه‌گیری batchها و watermark باید یکسان باشد؛ نباید یکی شامل overhead شبکه یا ترافیک کنترلی باشد و دیگری نباشد.
8. اگر N برابر صفر است، هیچ batchی نباید برای آن Stream وجود داشته باشد و هر دو مجموع باید صفر باشند.

D1 باید مجموع‌ها را از batchهای ثبت‌شده و معتبر خودش محاسبه کند؛ به مقدار اعلام‌شده در watermark اعتماد مستقیم نکند.

## 7. رفتار دریافت خارج از ترتیب

Watermark ممکن است پیش از آخرین batchها برسد. در این حالت:
- پیام امضا و هویت آن بررسی و به‌صورت pending ذخیره می‌شود.
- هیچ رزروی آزاد نمی‌شود.
- batchهای مفقود فقط تا cutoff و با همان هویت قابل دریافت‌اند.
- پس از هر batch معتبر، شرط کامل بودن sequence و تطبیق مجموع‌ها دوباره ارزیابی می‌شود.
- به محض کامل شدن توالی و تطبیق شمارنده‌ها، watermark قابل نهایی‌شدن است؛ مشروط به نبود conflict و رعایت تمام شروط دیگر.
- اگر cutoff برسد و شکاف باقی باشد، وضعیت uncertain/quarantine می‌شود و رزرو held می‌ماند.

اگر watermark دوم با event_id متفاوت برای همان Lease/Epoch برسد:
- اگر payload canonical آن دقیقاً یکسان باشد، duplicate معنایی ثبت می‌شود، اما دو watermark مستقل ایجاد نمی‌شود.
- اگر هر فیلد مؤثر متفاوت باشد، conflict امنیتی/حسابداری است؛ هیچ‌کدام نباید بی‌صدا جایگزین دیگری شود و release متوقف می‌ماند.

## 8. تعامل با Batch و Outbox→D1

- رویداد watermark از مسیر داخلی DO→D1 و Inbox اختصاصی رویدادهای quota عبور می‌کند؛ از endpoint عمومی/امضاشده گزارش خام Data Plane به‌عنوان میان‌بر استفاده نشود.
- رویدادهای batch و watermark باید کلید idempotency مستقل و namespaced داشته باشند.
- ثبت watermark pending، وضعیت بررسی و نتیجه نهایی باید قابل audit باشد.
- آزادسازی نهایی باید در همان D1 batch اتمیک با ثبت Inbox applied، تغییر Lease، ثبت release ledger و کاهش Subscription reservation انجام شود.
- ACK به منبع Outbox فقط بعد از نتیجه قطعی accepted یا duplicate صادر شود.
- timeout مبهم، خطای D1 یا شکست ACK نباید باعث آزادسازی مجدد شود؛ retry باید از Inbox و idempotency نتیجه قبلی را بازیابی کند.

## 9. شروط دقیق اجازه Release

همه شروط زیر باید هم‌زمان برقرار باشند:

- امضای معتبر و کلید مجاز برای همان source instance؛
- schema و event type پشتیبانی‌شده؛
- تطبیق کامل تمام شناسه‌ها و `reporting_mode`؛
- مشاهده نهایی پیش از/در لحظه مجاز پایان Lease؛
- دریافت پیش از/در cutoff؛
- watermark یکتا و بدون conflict؛
- توالی کامل 1..N؛
- نبود batch خارج از watermark؛
- تطبیق دقیق Upload و Download؛
- نبود overage یا محدودیت unresolved در Subscription؛
- reservation state هنوز `held` و مقدار held قابل اثبات؛
- transition شرطی و ثبت release ledger در D1 batch موفق.

اگر حتی یک شرط برقرار نباشد، نتیجه release نیست؛ پیام pending، rejected یا quarantined می‌شود و بر اساس نوع خطا رزرو حفظ می‌شود.

## 10. طبقه‌بندی خطاها و واکنش

| وضعیت | واکنش | آزادسازی |
|---|---|---|
| امضای نامعتبر یا key ناشناخته | امنیتی quarantine + هشدار | ممنوع |
| هویت یا epoch نامنطبق | quarantine | ممنوع |
| watermark زودتر از batchها | pending و انتظار تا cutoff | ممنوع |
| sequence gap در cutoff | uncertain + هشدار مدیر | ممنوع |
| counter mismatch | quarantine و بررسی منبع اندازه‌گیری | ممنوع |
| batch بالاتر از final sequence | conflict؛ توقف خودکار | ممنوع |
| watermark متعارض | conflict امنیتی/حسابداری | ممنوع |
| دریافت پس از cutoff | late quarantine | ممنوع خودکار |
| D1 failure/timeout | retry idempotent | فقط پس از commit قطعی |
| watermark معتبر و تطبیق کامل | finalized | مجاز، یک‌بار |

## 11. تغییرات داده‌ای موردنیاز برای Migration آینده

این سند DDL اجرایی تعریف نمی‌کند؛ اما Migration باید حداقل امکان ذخیره موارد زیر را فراهم کند:
- شناسه و payload hash پیام نهایی؛
- وضعیت watermark: pending / verified / finalized / quarantined؛
- final sequence و شمارنده‌های نهایی جهت‌دار؛
- زمان observed و received؛
- key_id و نتیجه اعتبارسنجی امضا (نه خود کلید محرمانه)؛
- دلیل conflict/quarantine و timestampهای audit؛
- قید یکتا برای یک watermark مؤثر به‌ازای Lease و measurement epoch؛
- اتصال watermark به Inbox و release ledger با idempotency قابل اثبات.

Payload خام یا canonical payload باید طبق سیاست retention و حفاظت داده ذخیره شود؛ از نگهداری secret یا کلید امضا در D1 خودداری شود.

## 12. تست‌های پذیرش اجباری پیش از پیاده‌سازی

1. امضای معتبر با کلید مجاز پذیرفته شود.
2. تغییر یک بایت در payload امضا را نامعتبر کند.
3. key_id ناشناخته یا متعلق به instance دیگر رد شود.
4. امضای الگوریتم/نسخه ناشناخته پذیرفته نشود.
5. شناسه اشتباه Lease، Assignment، Worker، Session یا epoch رد شود.
6. reporting_mode غیر Stream رد شود.
7. N=0 فقط با شمارنده‌های صفر و بدون batch پذیرفته شود.
8. توالی کامل 1..N و counters برابر، قابلیت finalize ایجاد کند.
9. یک sequence مفقود، release را متوقف کند.
10. batch با sequence بزرگ‌تر از N، conflict ایجاد کند.
11. مجموع Upload نابرابر، release را متوقف کند.
12. مجموع Download نابرابر، release را متوقف کند.
13. watermark قبل از batchها pending شود و پس از رسیدن batchهای کامل دوباره ارزیابی شود.
14. رسیدن cutoff با gap، رزرو را held نگه دارد.
15. دریافت watermark بعد از cutoff وارد quarantine شود.
16. watermark تکراری با payload یکسان idempotent باشد.
17. watermark متعارض برای همان Lease/Epoch release را متوقف کند.
18. دو Scheduler یا دو Dispatcher هم‌زمان فقط یک release ایجاد کنند.
19. timeout بعد از commit با retry موجب double-release نشود.
20. شکست D1 هیچ اثر حسابداری جزئی باقی نگذارد.
21. overage یا Subscription exhausted مانع finalize خودکار شود.
22. اعداد بایتی نامعتبر، منفی، اعشاری، خارج از سقف یا دارای قالب غیر canonical رد شوند.
23. چرخش کلید، Leaseهای قبلی را تا پایان cutoff قابل verify نگه دارد.
24. batch و watermark با نقطه اندازه‌گیری متفاوت هرگز با هم reconcile نشوند.

## 13. تصمیم‌های باز پیش از Migration

1. آیا Data Plane فعلی واقعاً می‌تواند برای هر Lease/Session، sequence پیوسته و شمارنده‌های تجمعی Upload/Download را از یک نقطه اندازه‌گیری واحد تولید کند؟
2. آیا همان instance می‌تواند پس از صدور watermark تضمین کند هیچ batch جدیدی برای آن epoch تولید نخواهد شد؟
3. قرارداد کلیدها: HMAC مجزای هر instance با rotation و revocation، یا امضای نامتقارن برای کاهش دامنه اعتماد؟
4. سیاست retention پیام‌های raw/canonical، watermark و audit.
5. مقدار grace و مدت نگهداری uncertain همچنان تصمیم‌های محصولی/عملیاتی جداگانه‌اند.

**پیشنهاد:** تا زمانی که دو قابلیت اول در Data Plane واقعی اثبات نشده‌اند، پیاده‌سازی آزادسازی خودکار Stream آغاز نشود. در صورت ناتوانی Data Plane در ارائه completeness، باید مالکیت گزارش‌دهی به مسیر دیگری تغییر کند یا رزروهای نامطمئن با فرایند اپراتوری مدیریت شوند؛ نباید watermark صوری ساخته شود.

## 14. مرز اجرا

- این سند طراحی است؛ کد اجرایی، Migration، Trigger و تست تغییر نکرده‌اند.
- هیچ Worker، D1، DO، KV، R2، Secret، Binding، Route یا دامنه Cloudflare تغییر نکرده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard فعال می‌ماند.
- WireGuard خارج از این مرحله است.
