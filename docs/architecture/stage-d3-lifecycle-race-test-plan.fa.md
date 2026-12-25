# برنامه آزمون رقابت Lifecycle و Admission Gate

**مبنای کد:** `d101ede42733f80450b720a03635a2d57ae08795` (سر PR #94)  
**نوع سند:** طراحی آزمون و معیار پذیرش؛ بدون پیاده‌سازی  
**هدف:** تبدیل یافته‌های PRهای #91 تا #94 به آزمون‌های قابل اجرا، با نتیجه مورد انتظار روشن برای هر رقابت.

> این سند انتخاب نهایی معماری Gate، مجوز تغییر Runtime/SQL/Migration یا تعیین سیاست اتصال‌های فعال نیست.

## 1. اصول آزمون

1. هر آزمون رقابت باید دو ترتیب ممکن را کنترل‌شده اجرا کند؛ اتکا به sleep یا زمان‌بندی تصادفی کافی نیست.
2. نقطه خطی‌سازی باید مشخص باشد. در طرح Gate مربوط به PR #92، نقطه پیشنهادی برای پذیرش Admission، تراکنش اتمیک `beginAdmission` در Gate است؛ این طرح هنوز تصمیم نهایی اجرایی نیست.
3. پاسخ گم‌شده پس از ارسال فرمان، نتیجه نامعلوم است؛ نه شکست قطعی و نه موفقیت. آزمون باید readback و replay همان شناسه فرمان/همان payload را بررسی کند.
4. صفر ردیف تغییرکرده در CAS، موفقیت محسوب نمی‌شود.
5. هیچ وضعیت D1 به‌تنهایی اثبات‌کننده تسویه Grant، بسته‌شدن Relay یا آزادشدن Coordinator slot نیست.
6. تست‌های SQLite، مدل خالص و Miniflare به‌تنهایی رفتار واقعی چند Durable Object و مرزهای اتمیک D1/DO را اثبات نمی‌کنند. هر سطح باید جداگانه نام‌گذاری شود.
7. در مسیرهای uncertain، آزمون باید حفظ رزرو مالی و اشغال Coordinator را تأیید کند؛ timeout نباید آن‌ها را آزاد کند.

## 2. قرارداد نتیجه

| نتیجه | معنی | اثر مجاز |
|---|---|---|
| `admitted` | Gate ticket، Coordinator و Quota Ledger با هویت یکسان readback شده‌اند و Grant مثبت وجود دارد | Admission موفق؛ سپس اجازه شروع Relay طبق ترتیب مصوب |
| `rejected_before_side_effects` | رد قطعی پیش از هر فرمان جانبی، یا اثبات readback‌شده عدم اعمال و عدم پرواز فرمان | رد درخواست؛ بدون رزرو Coordinator یا Grant |
| `uncertain` | فرمانی ممکن است اعمال شده باشد یا readback قطعی نیست | توقف fail-closed؛ حفظ وضعیت/رزرو تا reconciliation مبتنی بر مدرک |
| `conflict` | همان شناسه درخواست با payload/hash متفاوت یا generation/epoch منسوخ | رد؛ هیچ side effect جدیدی |
| `closed` | Gate برای Admission جدید بسته و وضعیت هدف D1 با CAS و readback تأیید شده است | جلوگیری از Admission جدید؛ درباره اتصال‌های موجود تصمیم جداگانه لازم است |

## 3. ماتریس رقابت‌های اصلی

| شناسه | رقابت / تزریق نقطه توقف | نتیجه‌ای که باید اثبات شود | شکست ممنوع |
|---|---|---|---|
| R01 | `beginAdmission` هم‌زمان با suspend؛ یک بار Gate ابتدا و یک بار suspend ابتدا | فقط یک ترتیب خطی معتبر؛ اگر Admission ticket زودتر پذیرفته شد، suspend تا تعیین تکلیف ticket barrier را کامل نکند؛ اگر Gate بسته شد، Admission جدید رد شود | فعال‌ماندن Assignment یا Credential پس از تعلیق موفق؛ Admission پس از بسته‌شدن Gate |
| R02 | Failover هم‌زمان با suspend، توقف بین خواندن D1 و batch نهایی failover | CAS نهایی باید Subscription status/revision و Assignment منبع با status و generation دقیق را بررسی کند؛ هدف پس از suspend فعال نشود | فعال‌سازی Assignment هدف برای Subscription معلق |
| R03 | دو failover هم‌زمان برای یک Subscription | تنها یک نسل هدف برنده شود؛ بازنده با CAS صفر ردیف/تعارض متوقف شود؛ Gate فقط به نسل برنده متصل بماند | دو Assignment فعال یا بازگشایی Gate با generation قدیمی |
| R04 | Worker terminal health با چند Subscription | برای هر Subscription lifecycle intent مستقل و Gate barrier مربوط به همان اشتراک پیش از terminal کردن Assignment اجرا شود | Trigger قدیمی پیش از Gate، Assignment را مستقیماً failed کند |
| R05 | Usage batch آخرین بایت سهمیه را مصرف می‌کند هم‌زمان با Admission | مصرف و exhaustion در ترتیب قطعی اعمال شوند؛ Admission بعد از exhaustion رد شود؛ Admission برنده باید مطابق قانون barrier و سیاست مصرف نهایی تعیین تکلیف شود | Grant جدید پس از قطعی‌شدن سهمیه صفر؛ دوباره‌شماری مصرف |
| R06 | Grant settlement یا stream finalization هم‌زمان با suspend | تغییر شمارنده‌ها و held reservation دقیقاً یک‌بار؛ Gate/lifecycle مستقل از تسویه بررسی شود | آزادسازی رزرو به‌دلیل revoke کردن D1 projection یا suspend |
| R07 | پاسخ Gate یا D1 پس از commit گم می‌شود | readback با request ID/hash؛ replay با همان command ID و payload؛ نتیجه به یک حالت قطعی همگرا شود | صدور ticket/Grant/رزرو دوم یا ساخت payload جدید در retry |
| R08 | دو recovery isolate یک snapshot را هم‌زمان بازیابی می‌کنند | فرمان‌های deterministic و replay-safe؛ فقط یک Coordinator reservation، یک Quota Session و یک Grant؛ readback هر دو مسیر یکسان | اتکا به D1 lease بدون fencing معتبر در DO |
| R09 | Assignment generation یا Subscription epoch بین snapshot و Gate تغییر می‌کند | Gate درخواست stale را رد کند؛ snapshot قدیمی به generation جدید تبدیل نشود | استفاده از Assignment یا epoch قدیمی |
| R10 | Credential rotate/revoke در زمان اتصال فعال | رفتار اتصال موجود طبق سیاست مستقل و مصوب تست شود؛ revoke به‌تنهایی close evidence نیست | آزادسازی slot یا settle کردن Grant صرفاً از روی تغییر Credential |
| R11 | تغییر `workers.infrastructure_state` در برابر health transition | تغییر metadata زیرساخت، Gate یا Worker health را تغییر ندهد؛ health transition از مسیر lifecycle کنترل‌شده عبور کند | تعبیر deploy/reconciliation به‌عنوان سلامت یا خرابی قطعی |
| R12 | خطای D1 پس از بسته‌شدن Gate ولی قبل از commit وضعیت تجاری | Gate بسته بماند؛ reconciliation فقط با readback و CAS وضعیت را کامل کند | بازگشایی خودکار با timeout یا حدس |
| R13 | trigger یا writer قدیمی خارج از Gate اجرا شود | تست یکپارچه ثابت کند مسیر مستقیم دیگر قادر به تغییر lifecycle بدون intent/barrier نیست | دورزدن Gate از طریق Trigger یا scheduler |
| R14 | Grant uncertain و Coordinator uncertain/closing | held reservation و slot حفظ شوند تا شواهد مستقل هر کدام فراهم شود | settlement یا release زمان‌محور و بدون مدرک |

## 4. سناریوهای تفصیلی و نقاط تزریق خطا

### A. Admission در برابر Suspend

- آماده‌سازی: Subscription فعال، Assignment نسل N فعال، Worker سالم، Credential فعال و Gate باز.
- اجرای اول: Gate، ticket را ثبت می‌کند؛ پاسخ به orchestrator گم می‌شود؛ Suspend شروع می‌شود.
- انتظار: retry همان request ID/hash را بازیابی کند؛ Suspend نتواند از ticket درحال‌اجرا عبور کند؛ پس از تکمیل یا abort ایمن ticket، lifecycle ادامه یابد.
- اجرای معکوس: Gate به closing می‌رود و barrier را ثبت می‌کند؛ Admission هم‌زمان فراخوانی می‌شود.
- انتظار: Admission جدید پذیرفته نشود؛ هیچ Coordinator reservation یا Grant ایجاد نشود.
- نکته: suspend موفق در D1 نباید به‌تنهایی به معنی بسته‌شدن اتصال Relay موجود باشد.

### B. Failover در برابر Suspend و Failover موازی

- بین source read و D1 batch نهایی failover، suspend را commit کنید.
- انتظار: guard نهایی failover به‌علت status/revision ناسازگار صفر ردیف تغییر دهد یا transaction را رد کند؛ Assignment هدف active نشود.
- دو failover با generation منبع یکسان را barrier-synchronize کنید.
- انتظار: فقط یکی generation بعدی را ثبت و فعال کند؛ دیگری stale/conflict شود.
- Gate هرگز با پیام دیررس نسل قدیمی باز نشود.

### C. Worker terminal health چنداشتراکی

- Worker دارای حداقل دو Assignment از دو Subscription باشد.
- health transition را آغاز کنید و هر Gate را جداگانه در حالت open/closing/uncertain قرار دهید.
- انتظار: هیچ triggerی پیش از barrier مربوطه Assignment را failed نکند.
- اگر یکی از Gateها پاسخ نامعلوم دارد، فقط lifecycle همان Subscription در حالت pending/uncertain باقی بماند؛ وضعیت سایر Subscriptionها مستقل و قابل ردیابی باشد.
- نیاز طراحی: trigger فعلی `trg_worker_terminal_health_fails_assignments` باید پیش از پیاده‌سازی Gate بازنگری شود؛ این سند تغییر آن را تجویز یا اجرا نمی‌کند.

### D. Quota exhaustion در برابر Admission

- یک usage batch معتبر با مقدار دقیقاً برابر quota باقی‌مانده آماده کنید.
- دو ترتیب کنترل‌شده بسازید: ابتدا اعمال batch/exhaustion، سپس Admission؛ و ابتدا پذیرش ticket، سپس batch.
- انتظار: هر دو ترتیب با یک قاعده تجاری واحد سازگار باشند؛ هیچ Grant مثبت پس از exhaustion قطعی صادر نشود.
- اگر ticket قبل از exhaustion پذیرفته شده است، barrier باید مشخص کند آیا آن ticket تکمیل می‌شود یا به‌صورت ایمن رد می‌شود؛ این سیاست هنوز نیازمند تصمیم صریح است.
- Usage counters و Grant settlement باید idempotent بمانند.

### E. پاسخ نامعلوم و بازیابی هم‌زمان

- پس از ارسال هر فرمان به Gate، Coordinator یا Ledger، پاسخ را عمداً حذف کنید.
- همان request/command ID و payload را از دو isolate replay کنید.
- در هر مرحله state و command receipt را از منبع authoritative بخوانید.
- انتظار: یک نتیجه واحد؛ exact replay مجاز؛ payload متفاوت conflict؛ وضعیت غیرقابل‌اثبات uncertain.
- اگر یک DO فعلی command idempotency یا readback لازم را ندارد، ادغام آن در orchestration تا رفع این شکاف متوقف بماند.

## 5. نیازمندی‌های Harness

1. **Barrier قابل‌کنترل:** Promise/deferred barrier در نقاط دقیق قبل/بعد از commit، نه sleep.
2. **Fault injector:** قابلیت drop response، throw قبل از send، throw بعد از send، timeout و retry.
3. **دو isolate مستقل:** دو instance runtime با دسترسی به همان D1 و DO namespace شبیه‌سازی‌شده برای رقابت recovery.
4. **Readback API:** مشاهده ticket، command receipt، Coordinator record، Quota Session/Grant و D1 rowها.
5. **Invariant checker:** بررسی شمارش Assignment فعال، تعداد Grant، reserved/consumed bytes، Coordinator slot و Gate epoch.
6. **تکرارپذیری:** seed ثابت، ترتیب barrier ثبت‌شده، و گزارش قابل بازتولید.
7. **تفکیک سطح شواهد:** برچسب جدا برای pure model، SQLite integration، Miniflare/DO runtime، و هر تست واقعی Cloudflare. تست محلی نباید به‌عنوان اثبات رفتار live معرفی شود.

## 6. معیارهای پذیرش پیش از هر Runtime Gate

- تمام R01 تا R14 آزمون مشخص و assertion قابل‌اندازه‌گیری داشته باشند.
- برای هر lifecycle writer در PR #94، مسیر ورود به پروتکل Gate یا دلیل مستند عدم نیاز تعیین شده باشد.
- هیچ Trigger قدیمی نتواند پیش از barrier، وضعیت مؤثر Subscription/Assignment را تغییر دهد.
- همه CASها expected status، generation/epoch و revision را در همان mutation نهایی کنترل کنند؛ صفر ردیف تغییر، موفقیت نیست.
- command ID و payload در retry ثابت بمانند؛ idempotency در خود DO authoritative باشد.
- unknown outcome به uncertain تبدیل شود و هیچ timeout به‌تنهایی reservation/slot را آزاد نکند.
- سیاست اتصال‌های موجود پس از suspend، cancel، exhaustion، credential revoke و failover جداگانه تصویب و آزمون شود.
- CI روی SHA دقیق، همه تست‌های لازم را کامل و سبز کند؛ تست لغوشده یا ناقص موفقیت نیست.

## 7. تصمیم‌های باز؛ عمداً تعیین‌نشده

1. انتخاب نهایی Subscription Gate DO یا مرجع سریال‌سازی جایگزین.
2. semantics دقیق Subscription revision و منبع افزایش monotonic آن.
3. پروتکل نهایی Worker terminal health و تبدیل Trigger مستقیم به lifecycle intent.
4. ترتیب خطی‌سازی usage exhaustion در برابر Admission ticket پذیرفته‌شده.
5. رفتار اتصال‌های از قبل فعال بعد از suspend/cancel/exhaustion/failover/credential revoke.
6. مرجع authoritative برای وضعیت D1 در برابر Gate و سیاست recovery هنگام شکست D1 بعد از بستن Gate.
7. سطح تست لازم برای اثبات رفتار Cloudflare edge و محدودیت‌های محیط محلی.

## 8. محدوده تغییر

این سند فقط برنامه آزمون و معیار پذیرش است. هیچ کد اجرایی، SQL/DDL، Migration، binding، secret، route، webhook، scheduler، Cloudflare resource، deployment یا production activation اضافه یا تغییر نمی‌دهد. PR مربوط باید Draft و باز بماند و ادغام نشود.
