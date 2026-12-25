# ممیزی شواهد خاتمهٔ سمت سرور در مدل A

## وضعیت

این سند ادامهٔ PR75 و تصمیم تأییدشدهٔ مدل A است: یک Grant برای هر اتصال. هدف، تعیین این است که آیا Relay می‌تواند در اثر quota exhaustion یا Grant expiry بدون اتکا به close تمیز Peer، Grant را تسویه و ظرفیت Coordinator را آزاد کند.

این PR فقط ممیزی آفلاین است؛ هیچ کد اجرایی، Migration، binding، route، secret، منبع Cloudflare یا ترافیک زنده‌ای تغییر نمی‌کند. هیچ مقدار عددی جدیدی تصویب نمی‌شود.

## یافته‌های مستقیم از پیاده‌سازی فعلی

### 1. Terminal orchestrator فعلی فقط peer clean-close را می‌پذیرد

`settleAndCloseRelay` فقط وقتی وارد مسیر تسویه می‌شود که همهٔ شروط زیر برقرار باشند:

- Relay واقعاً start شده باشد؛
- نتیجه uncertain نباشد؛
- reason دقیقاً `websocket_clean_peer_close` باشد؛
- close evidence با connectionId و fencingToken همان اتصال منطبق باشد؛
- code برابر 1000 و `wasClean === true` باشد؛
- شمارنده‌های upload/download معتبر و جمع آن‌ها برابر totalBytes باشد.

بنابراین quota exhaustion، Grant expiry، TCP EOF، خطای transport و local close با قرارداد فعلی قابل تسویهٔ عادی نیستند. مسیر fail-closed، Grant را uncertain می‌کند و Coordinator را آزاد نمی‌کند.

### 2. Bridge پیش از خاتمه، بودجه را متوقف و transport را محلی می‌بندد

در `prepared-websocket-tcp-bridge.ts`، تابع terminate ابتدا state را stopped می‌کند، بودجه را متوقف می‌کند، queue را fail می‌کند، reader را cancel و writer را abort می‌کند، TCP socket را می‌بندد و در صورت نیاز `webSocket.close` را فراخوانی می‌کند.

رویداد close که پس از این توقف برسد، به‌دلیل stopped بودن state نادیده گرفته می‌شود. در نتیجه این رویداد نمی‌تواند به‌اشتباه به‌عنوان peer-close evidence پذیرفته شود؛ این حفاظ باید حفظ شود.

### 3. Promiseهای pump و snapshot شمارنده‌ها به‌تنهایی اثبات پایان transport نیستند

`Promise.allSettled(pumps)` نشان می‌دهد pumpهای محلی settle شده‌اند؛ اما به‌تنهایی اثبات نمی‌کند که:

- runtime واقعاً WebSocket را بسته و دیگر داده‌ای تحویل نمی‌دهد؛
- تمام write/sendهای پذیرفته‌شده به مقصد نهایی رسیده‌اند؛
- نتیجهٔ close در لایهٔ transport قطعی و قابل بازیابی است؛
- هیچ callback یا event دیررس دیگری وجود ندارد.

پس نباید صرفاً با تغییر شرط terminal orchestrator از «peer clean close» به «هر terminal result» ظرفیت را آزاد کرد.

### 4. شمارنده‌ها قبل از forward ثبت می‌شوند

بودجه هنگام reserve کردن chunk، بایت‌ها را ثبت می‌کند و سپس forward انجام می‌شود. اگر write یا send شکست بخورد، نتیجه عمداً uncertain است؛ زیرا معلوم نیست مقصد چه مقدار از داده را دریافت کرده است. این رفتار محافظه‌کارانه باید حفظ شود. گزارش مصرف نهایی نباید بدون تفکیک bytes reserved، bytes accepted by runtime و bytes authoritatively delivered، از روی یک شمارندهٔ محلی تفسیر شود.

## تفکیک دو مفهوم که باید در طراحی بعدی حفظ شوند

1. **Quota settlement evidence:** شواهد کافی برای تعیین مصرف نهایی Grant و آزادسازی reservation آن در Quota Ledger.
2. **Connection resource release evidence:** شواهد کافی برای اینکه Coordinator بتواند slot اتصال را آزاد کند.

این دو لزوماً یک رویداد یا یک مدرک نیستند. ممکن است مصرف quota قابل تعیین باشد، اما وضعیت transport یا slot هنوز نامطمئن باشد. در چنین وضعیتی نباید با یک عملیات واحد هر دو را آزاد کرد.

## گزینه‌های معماری قابل بررسی

### گزینهٔ A — فقط peer clean-close

- تنها peer clean-close معتبر به تسویهٔ عادی و آزادسازی slot منجر می‌شود.
- quota exhaustion و expiry به وضعیت uncertain می‌روند تا reconciliation مستقل، وضعیت نهایی را اثبات کند.
- ساده و امن است، اما ممکن است slotها را برای مدت طولانی اشغال نگه دارد و نیازمند reconciler عملیاتی قابل اتکا است.

### گزینهٔ B — اثبات خاتمهٔ transport از سمت runtime

یک قرارداد جداگانه برای خاتمهٔ server-initiated طراحی شود. این قرارداد باید به‌طور مستقل اثبات کند که:

- Relay دیگر هیچ payload جدیدی را قبول یا forward نمی‌کند؛
- تمام pumpها و عملیات I/O در حال اجرا پایان یافته‌اند؛
- WebSocket و TCP leg در runtime به وضعیت terminal قطعی رسیده‌اند؛
- آخرین شمارنده‌ها پس از توقف تمام عملیات، immutable و قابل readback هستند؛
- مدرک به connectionId، fencingToken، grantId، measurementEpoch و یک terminal operation ID ثابت bind شده است؛
- replay همان مدرک و همان شمارنده‌ها را بازمی‌گرداند؛
- timeout یا پاسخ مبهم به uncertain منتهی می‌شود، نه release.

**مانع:** در کد فعلی، `done` و اتمام pumpها چنین گواهی کاملی نیستند. پیش از انتخاب این گزینه باید قابلیت‌های واقعی Cloudflare Workers WebSocket/TCP runtime و رفتار close را در محیط تست‌شده اثبات کرد. نباید semantics را حدس زد.

## قرارداد پیشنهادی برای پیاده‌سازی بعدی

- peer clean-close فعلی بدون تغییر باقی بماند.
- local close، quota exhaustion و expiry هرگز به peer evidence تبدیل نشوند.
- Terminal result باید علت خاتمه و منبع مدرک را صریح کند؛ یک boolean عمومی مثل `clean` کافی نیست.
- Grant settlement و Coordinator release دو transition مستقل و idempotent باشند.
- در صورت قطعی بودن مصرف ولی نامشخص بودن transport، فقط transition قابل اثبات انجام شود و slot تا evidence مستقل آزاد نشود.
- گزارش نهایی بعد از توقف قطعی تمام عملیات تولید شود؛ گزارش زودتر از آن immutable تلقی نشود.
- هر عملیات terminal دارای ID، payload hash، fencing و readback دقیق باشد.
- اختلاف هویت، شمارنده، deadline یا پاسخ مبهم، وضعیت را uncertain نگه دارد.
- هیچ release مبتنی بر timeout صرف، close محلی یا حدس دربارهٔ delivery مجاز نیست.

## ماتریس تست اجباری

| سناریو | انتظار |
|---|---|
| peer clean-close پس از start | مسیر فعلی settle و close، با readback کامل |
| peer abnormal-close | uncertain؛ بدون آزادسازی slot |
| quota exhaustion | عدم پذیرش payload بیشتر؛ بدون peer evidence؛ فقط با مدرک مستقل terminal قابل reconcile |
| Grant expiry | همانند quota exhaustion؛ عدم forward پس از expiry |
| local close | بدون peer evidence |
| TCP EOF | بدون peer evidence؛ uncertain مگر transport terminal مستقل اثبات شود |
| write/send failure | شمارنده و نتیجه ambiguous؛ بدون refund یا release حدسی |
| pump completion با WebSocket هنوز باز | عدم release |
| late event بعد از stop | عدم ارتقای evidence |
| lost settlement response | exact Quota Ledger readback |
| lost Coordinator response | exact Coordinator readback |
| replay terminal operation | همان IDs، payload، counters و evidence |
| counter mismatch | uncertain؛ بدون release |

## نتیجه و گام بعد

**پیاده‌سازی D3-D هنوز نباید شرط پذیرش terminal را تضعیف کند.** مدل A تأیید شده است، اما مدل A به‌تنهایی نوع evidence لازم برای خاتمهٔ server-initiated را تعیین نمی‌کند.

گام فنی بعدی باید یک proof-of-capability آفلاین/تست‌شده برای رفتار واقعی Worker runtime و سپس طراحی دو transition مستقل (quota settlement و connection release) باشد. تا آن زمان، رفتار fail-closed فعلی حفظ می‌شود.

## حفاظ‌ها

هیچ policy عددی، Grant TTL، reporting deadline یا retention مدت‌دار در این سند تصویب نمی‌شود. هیچ production binding، route، secret، migration، Cloudflare resource، webhook، cron یا deployment فعال نمی‌شود. همهٔ PRها Draft/open/unmerged باقی می‌مانند.