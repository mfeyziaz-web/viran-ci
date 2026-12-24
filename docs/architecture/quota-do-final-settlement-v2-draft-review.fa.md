# بازبینی پیش‌نویس SQLite تسویه نهایی Quota DO→D1 نسخه ۲

**وضعیت:** پیش‌نویس DDL و تست محلی SQLite؛ نه Migration اجرایی  
**شاخه:** `develop`  
**دامنه:** فقط مسیر `quota_do_final`؛ مسیر Data Plane Stream هنوز در این مرحله ادغام نشده است.

## 1. فایل‌ها

- `docs/sql/quota-do-final-settlement-v2.draft.sql`
- `docs/sql/test_quota_do_final_settlement_v2.py`
- `.github/workflows/capacity-accounting-tests.yml`

این DDL فقط بعد از `docs/sql/core-platform-schema.draft.sql` روی دیتابیس موقت SQLite آزمایش می‌شود. هیچ فایل زیر `migrations/` تغییر نکرده است.

## 2. رفتار آزمایش‌شده

- Lease جدید در این پیش‌نویس فقط با `reporting_mode = quota_do_final` پذیرفته می‌شود؛ سایر modeها fail-closed هستند.
- صدور Grant باید identity کامل Session، source و measurement epoch، cutoff، state اولیه و رزرو برابر کل Grant داشته باشد.
- Trigger صدور، رزرو را در همان عملیات درج Lease به `subscriptions.reserved_bytes` اضافه می‌کند و سقف اشتراک را کنترل می‌کند.
- Inbox دارای کلید یکتای `(ledger_id, event_id)` و idempotency key یکتا است؛ payload و هویت پس از درج immutable هستند.
- Inbox فقط وقتی می‌تواند `applied` شود که state دامنه‌ای متناظر موجود باشد: Lease برای issued، settlement برای settled، وضعیت uncertain برای uncertain، و نبود Lease فعال برای ledger revoked.
- تسویه نهایی فقط یک بار برای هر Grant ثبت می‌شود و شناسه Subscription/Assignment/Worker/Session/source/epoch را تطبیق می‌دهد.
- زمان مشاهده باید داخل بازه Lease باشد؛ زمان دریافت باید قبل از cutoff باشد؛ ترتیب observed/settled/received کنترل می‌شود.
- در تسویه جزئی، مصرف واقعی به `used_bytes` افزوده و کل رزرو Grant از `reserved_bytes` آزاد می‌شود؛ بخش استفاده‌نشده در `quota_reservation_releases` ثبت می‌شود.
- در تسویه کامل، رکورد release برای مقدار صفر ساخته نمی‌شود.
- گزارش دیررس معتبر برای Lease منقضی یا revoked، وضعیت دسترسی قبلی را حفظ می‌کند و فقط حسابداری/گزارش را نهایی می‌کند.
- settlement با هویت نادرست، cutoff گذشته یا headroom ناکافی رد می‌شود و رزرو/مصرف را تغییر نمی‌دهد.
- یک Lease از نوع DO نمی‌تواند از مسیر `usage_batches` تسویه شود.
- state transitionهای Lease و Inbox و رکوردهای settlement/release در برابر بازنویسی محافظت شده‌اند.

## 3. نتیجه تست

آخرین CI:
- Run: `48313143773`
- Commit: `145b2e9beb33c0edac45cc57a736759e01685c1a`
- نتیجه: success
- تست اختصاصی Quota DO: 15 تست موفق
- تست زنجیره واقعی Migrationها: 3 تست موفق
- تمام تست‌های قبلی workflow نیز موفق شدند.

لینک: https://github.com/mfeyziaz-web/viran/actions/runs/48313143773

تست جدید، Migrationهای واقعی `0001` تا `0008` را به ترتیب روی SQLite خالی اجرا می‌کند، سپس پیش‌نویس DO را روی همان دیتابیس اعمال می‌کند و `PRAGMA foreign_key_check` را بررسی می‌کند. این نتیجه سازگاری ساختاری SQLite را تأیید می‌کند؛ اثبات سازگاری کامل با D1، صحت همه رفتارهای عملیاتی یا موفقیت اجرای Worker نیست.

**اصلاح ثبت CI قبلی:** Run شماره `48312222615` متعلق به Commit `3e53b12d...` بود، نه Commit مستندات `e8dcd58b...` که پس از آن ثبت شد.

## 4. محدودیت‌ها و موانع باقی‌مانده

1. **صدور event واقعی:** Dispatcher/consumer هنوز وجود ندارد. قرارداد و منطق اتمیک D1 باید بعداً به کد DO Outbox متصل شود.
2. **رفتار ترکیبی با Data Plane:** اجرای زنجیره واقعی Migrationها و اعمال DDL پیش‌نویس روی آن اکنون در CI آزمایش می‌شود. با این حال Trigger قدیمی `trg_usage_batch_validation_apply` هنوز رزرو اشتراک را هنگام رسیدن مصرف به سقف صفر می‌کند و Leaseهای فعال دیگر را revoke می‌کند. تست فعلی این مانع را از متن Trigger شناسایی می‌کند؛ سناریوی رفتاری کامل و جایگزینی Trigger هنوز لازم است.
3. **Data Plane Stream:** پیش‌نویس فعلی عمداً `data_plane_stream` را برای درج Lease جدید رد می‌کند. Triggerهای `usage_batches`، Watermark، reservation projection و مسیر Stream باید جداگانه بازطراحی و سپس در یک طرح مشترک ادغام شوند.
4. **Legacy rows:** هیچ backfill خودکاری انجام نشده؛ Leaseهای قدیمی تا reconciliation از مسیر جدید خارج می‌مانند.
5. **Inbox conflict handling:** schema جدول conflict را فراهم می‌کند، اما کد مصرف‌کننده برای تشخیص duplicate همسان، ثبت hash متعارض و quarantine هنوز نوشته نشده است.
6. **Outbox payload:** Outbox فعلی DO هنوز snapshot عمومی نسخه ۱ می‌نویسد؛ payload نوع‌دار و پایدار برای eventهای issued/settled هنوز پیاده نشده است.
7. **Ledger identity:** شناسه پایدار `ledger_id` باید در خود DO و D1 ثبت و با eviction/restart واقعی اثبات شود.
8. **D1 concurrency/retry:** تست‌های هم‌زمانی Dispatcher، commit موفق D1 با شکست ACK در DO، replay و تست‌های واقعی D1 هنوز اجرا نشده‌اند.
9. **Expiry/revoke orchestration:** این DDL فقط پذیرش settlement معتبر را مدل می‌کند؛ زمان‌بندی cutoff، آزادسازی پس از reconciliation و عملیات Finance هنوز به سرویس/سیاست نیاز دارند.
10. **Stream accounting:** تا زمانی که هر دو مسیر در یک projection مشترک `reserved_bytes` را به‌درستی حفظ نکنند، این پیش‌نویس قابل تبدیل به Migration اجرایی نیست.

## 5. مرز تغییرات

- هیچ فایل زیر `migrations/` تغییر نکرد.
- هیچ Worker، D1، Durable Object، KV، R2، Binding، Secret، Route، دامنه یا منبع Cloudflare تغییر نکرد.
- هیچ Deploy یا remote Wrangler اجرا نشد.
- هیچ داده‌ای حذف یا backfill نشد.
- Dispatcher ساخته نشد.

## 6. گیت بعدی

گام بعدی باید طراحی Triggerهای جایگزین برای حسابداری مشترک Stream و DO باشد؛ با حفظ رزروهای نامطمئن، جلوگیری از صفرشدن کورکورانه reserved_bytes، و تعریف مسیر Final Watermark برای Stream. این تغییر ابتدا باید فقط در پیش‌نویس و تست‌های SQLite روی زنجیره واقعی Migrationها انجام شود. فقط پس از عبور تست‌های هر دو مسیر، می‌توان سراغ Migration اجرایی، D1 Inbox و Dispatcher رفت.
