window.__ModuleLoader__.load({
  id: 'dsh-voice-hints',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');
    var h = React.createElement;
    var useState = React.useState;
    var useEffect = React.useEffect;
    var useRef = React.useRef;

    var inject = ['slots'];
    exports.inject = inject;

    var API = '/voice-hints';
    var TEXT_MAX_CHARS = 120;

    var TOGGLES = [
      { key: 'enabled', label: '启用语音提示（总开关）' },
      { key: 'announceApproval', label: '需要授权时提醒' },
      { key: 'announceQuestion', label: '需要选择时提醒' },
      { key: 'announceCompletion', label: '任务完成时提醒' },
      { key: 'notifyCompletion', label: '任务完成时显示桌面通知' },
      { key: 'announceError', label: '任务出错时提醒' },
    ];

    var CUE_FIELDS = [
      {
        key: 'approvalText',
        label: '授权提示语',
        placeholder: '有个操作需要你授权，请看一下。',
        hint: '需要你授权时朗读；留空会恢复默认句。',
      },
      {
        key: 'questionText',
        label: '选择提示语',
        placeholder: '有个问题需要你选择，请看一下。',
        hint: '需要你选择时朗读；留空会恢复默认句。',
      },
      {
        key: 'completionText',
        label: '固定完成提示语',
        placeholder: '任务完成了。',
        hint: '完成方式选“固定完成句”，或没有可用摘要时朗读。',
      },
      {
        key: 'errorText',
        label: '出错提示语',
        placeholder: '这轮任务出错了，请看一下。',
        hint: '任务出错时朗读；留空会恢复默认句。',
      },
    ];

    var NUMBER_FIELDS = [
      {
        key: 'summaryMaxChars',
        label: '摘要最多字符数',
        min: 8,
        max: 200,
        step: 1,
        integer: true,
        hint: '8–200 个字符',
      },
      {
        key: 'maxDurationSeconds',
        label: '最长播放秒数',
        min: 1,
        max: 30,
        step: 1,
        hint: '普通提示 1–30 秒；AI 摘要始终完整播放，不截断',
      },
      {
        key: 'delayMs',
        label: '等待多久才提醒（毫秒）',
        min: 0,
        max: 5000,
        step: 100,
        integer: true,
        hint: '0–5000 毫秒，避免自动处理时误报',
      },
    ];

    function requestJson(path, options) {
      return fetch(API + path, options).then(function (response) {
        return response.text().then(function (text) {
          var data = {};
          try {
            data = text ? JSON.parse(text) : {};
          } catch (error) {
            data = {};
          }
          if (!response.ok || !data.ok) {
            var message = data && data.error ? data.error : 'HTTP ' + response.status;
            var error = new Error(message);
            error.status = response.status;
            throw error;
          }
          return data;
        });
      });
    }

    function postJson(path, payload) {
      return requestJson(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
    }

    function friendlyError(error) {
      var message = error && error.message ? error.message : '未知错误';
      if (error && error.status === 401) return '需要重新登录 DSH（401）';
      if (error && error.status === 403) return '当前页面无权访问本地设置接口（403）';
      if (message.indexOf('unavailable or busy') >= 0) {
        return '官方语音服务暂不可用或正在播放其他提示，请稍后再试。';
      }
      return message;
    }

    function formatBytes(bytes) {
      var value = typeof bytes === 'number' && isFinite(bytes) ? bytes : 0;
      if (value < 1024) return Math.round(value) + ' B';
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
      return (value / (1024 * 1024)).toFixed(2) + ' MB';
    }

    function withField(object, key, value) {
      var next = Object.assign({}, object);
      next[key] = value;
      return next;
    }

    function draftsFrom(settings) {
      var drafts = {};
      NUMBER_FIELDS.forEach(function (field) {
        drafts[field.key] = String(settings[field.key]);
      });
      return drafts;
    }

    function labelForVoice(id, voices) {
      for (var index = 0; index < voices.length; index += 1) {
        if (voices[index].id === id) return voices[index].label;
      }
      return id;
    }

    function Toggle(props) {
      return h(
        'label',
        {
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            cursor: 'pointer',
            fontSize: '13px',
            color: 'var(--dsw-alias-label-primary, inherit)',
          },
        },
        h('input', {
          type: 'checkbox',
          checked: Boolean(props.checked),
          onChange: function (event) {
            props.onChange(event.target.checked);
          },
          style: {
            width: '15px',
            height: '15px',
            accentColor: 'var(--dsw-alias-brand-primary, #4d6bfe)',
            cursor: 'pointer',
          },
        }),
        h('span', null, props.label),
      );
    }

    function VoiceHintsSettings() {
      var settingsState = useState(null);
      var settings = settingsState[0];
      var setSettings = settingsState[1];

      var numberDraftsState = useState({});
      var numberDrafts = numberDraftsState[0];
      var setNumberDrafts = numberDraftsState[1];

      var voicesState = useState([]);
      var voices = voicesState[0];
      var setVoices = voicesState[1];

      var defaultVoiceState = useState('');
      var defaultVoice = defaultVoiceState[0];
      var setDefaultVoice = defaultVoiceState[1];

      var defaultsState = useState({});
      var defaults = defaultsState[0];
      var setDefaults = defaultsState[1];

      var cacheState = useState({
        enabled: true,
        entries: 0,
        bytes: 0,
        limitBytes: 16 * 1024 * 1024,
      });
      var cache = cacheState[0];
      var setCache = cacheState[1];

      var textMaxState = useState(TEXT_MAX_CHARS);
      var textMaxChars = textMaxState[0];
      var setTextMaxChars = textMaxState[1];

      var loadErrorState = useState('');
      var loadError = loadErrorState[0];
      var setLoadError = loadErrorState[1];

      var saveTextState = useState('');
      var saveText = saveTextState[0];
      var setSaveText = saveTextState[1];

      var previewStatusState = useState('');
      var previewStatus = previewStatusState[0];
      var setPreviewStatus = previewStatusState[1];

      var busyState = useState('');
      var busy = busyState[0];
      var setBusy = busyState[1];

      var mountedRef = useRef(true);
      var lastSavedRef = useRef(null);
      var saveChainRef = useRef(Promise.resolve());
      var saveSeqRef = useRef(0);
      var lastVolumeCommitRef = useRef(null);

      function loadSettings() {
        setLoadError('');
        requestJson('/state', { headers: { accept: 'application/json' } })
          .then(function (data) {
            if (!mountedRef.current) return;
            setSettings(data.settings);
            setNumberDrafts(draftsFrom(data.settings));
            setVoices(data.voices || []);
            setDefaultVoice(data.defaultVoice || '');
            setDefaults(data.defaults || {});
            setCache(data.cache || { enabled: true, entries: 0, bytes: 0, limitBytes: 16 * 1024 * 1024 });
            setTextMaxChars(data.textMaxChars || TEXT_MAX_CHARS);
            lastSavedRef.current = Object.assign({}, data.settings);
            lastVolumeCommitRef.current = Math.round(data.settings.volume * 100);
            setSaveText('');
          })
          .catch(function (error) {
            if (!mountedRef.current) return;
            setLoadError(friendlyError(error));
          });
      }

      useEffect(function () {
        mountedRef.current = true;
        loadSettings();
        return function () {
          mountedRef.current = false;
        };
      }, []);

      function persistPatch(patch, options) {
        if (!settings || !lastSavedRef.current) return Promise.resolve(null);
        var keys = Object.keys(patch);
        var previous = {};
        keys.forEach(function (key) {
          previous[key] = lastSavedRef.current[key];
        });
        setSettings(function (prev) {
          return Object.assign({}, prev, patch);
        });
        var seq = ++saveSeqRef.current;
        setSaveText('正在保存…');
        var request = saveChainRef.current.then(function () {
          return postJson('/settings', patch);
        });
        saveChainRef.current = request.catch(function () {});
        return request
          .then(function (data) {
            if (!mountedRef.current) return data;
            var saved = {};
            keys.forEach(function (key) {
              if (data.settings && Object.prototype.hasOwnProperty.call(data.settings, key)) {
                saved[key] = data.settings[key];
              }
            });
            lastSavedRef.current = Object.assign({}, lastSavedRef.current, saved);
            setSettings(function (prev) {
              return Object.assign({}, prev, saved);
            });
            setCache(data.cache || {});
            setVoices(data.voices || []);
            setDefaultVoice(data.defaultVoice || '');
            if (options && typeof options.onSaved === 'function') options.onSaved(data);
            if (seq === saveSeqRef.current) setSaveText('设置已保存');
            return data;
          })
          .catch(function (error) {
            if (!mountedRef.current) return null;
            setSettings(function (prev) {
              return Object.assign({}, prev, previous);
            });
            if (options && typeof options.onError === 'function') options.onError(error);
            setSaveText('保存失败：' + friendlyError(error));
            return null;
          });
      }

      function handleToggle(key, checked) {
        persistPatch(withField({}, key, checked));
      }

      function handleSelect(key, value) {
        persistPatch(withField({}, key, value));
      }

      function handleTextChange(key, value) {
        setSettings(function (prev) {
          return withField(prev, key, value);
        });
      }

      function handleTextBlur(key) {
        if (!settings || !lastSavedRef.current) return;
        if (settings[key] === lastSavedRef.current[key]) return;
        persistPatch(withField({}, key, settings[key]));
      }

      function handleVolumeChange(event) {
        var next = Number(event.target.value) / 100;
        setSettings(function (prev) {
          return withField(prev, 'volume', next);
        });
        setPreviewStatus('当前音量 ' + Math.round(next * 100) + '%，点击试听确认。');
      }

      function handleVolumeCommit(event) {
        var next = Number(event.currentTarget.value) / 100;
        var rounded = Math.round(next * 100);
        if (lastVolumeCommitRef.current === rounded) return;
        lastVolumeCommitRef.current = rounded;
        persistPatch({ volume: next }, {
          onError: function () {
            lastVolumeCommitRef.current = lastSavedRef.current
              ? Math.round(lastSavedRef.current.volume * 100)
              : null;
          },
        });
      }

      function handleNumberChange(key, value) {
        setNumberDrafts(function (prev) {
          return withField(prev, key, value);
        });
      }

      function handleNumberBlur(field) {
        if (!settings) return;
        var raw = numberDrafts[field.key];
        var value = Number(raw);
        if (raw === '' || !isFinite(value)) {
          setSaveText('请输入有效的数字。');
          setNumberDrafts(function (prev) {
            return withField(prev, field.key, String(settings[field.key]));
          });
          return;
        }
        if (field.integer && !Number.isInteger(value)) {
          setSaveText('请输入整数。');
          setNumberDrafts(function (prev) {
            return withField(prev, field.key, String(settings[field.key]));
          });
          return;
        }
        if (value < field.min || value > field.max) {
          setSaveText('请输入 ' + field.min + ' 到 ' + field.max + ' 之间的数字。');
          setNumberDrafts(function (prev) {
            return withField(prev, field.key, String(settings[field.key]));
          });
          return;
        }
        if (value === settings[field.key]) return;
        persistPatch(withField({}, field.key, value), {
          onSaved: function (data) {
            setNumberDrafts(function (prev) {
              return withField(prev, field.key, String(data.settings[field.key]));
            });
          },
          onError: function () {
            setNumberDrafts(function (prev) {
              return withField(prev, field.key, String(lastSavedRef.current[field.key]));
            });
          },
        });
      }

      function handlePreview(key) {
        if (busy || !settings) return;
        var payload = { volume: settings.volume };
        if (key !== 'volume') payload.text = settings[key] || defaults[key] || '';
        var label = key === 'volume' ? '当前音量' : '提示语';
        setBusy(key);
        setPreviewStatus('正在试听' + label + '…');
        var request = saveChainRef.current.then(function () {
          return postJson('/preview', payload);
        });
        request
          .then(function (data) {
            if (!mountedRef.current) return;
            lastSavedRef.current = Object.assign({}, lastSavedRef.current, { volume: data.volume });
            lastVolumeCommitRef.current = Math.round(data.volume * 100);
            setSettings(function (prev) {
              return withField(prev, 'volume', data.volume);
            });
            setCache(data.cache || {});
            var cacheNote = data.cache && data.cache.enabled === false
              ? '缓存已关闭'
              : data.cached
                ? '缓存命中，未重新合成'
                : '新合成并已缓存';
            setPreviewStatus(
              '已朗读：' + (data.previewText || data.text) + '（' + data.percent + '%，' + cacheNote + '）',
            );
            setSaveText('设置已保存');
          })
          .catch(function (error) {
            if (!mountedRef.current) return;
            setPreviewStatus('试听失败：' + friendlyError(error));
          })
          .finally(function () {
            if (mountedRef.current) setBusy('');
          });
      }

      function handleClearCache() {
        if (busy || !cache.entries) return;
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          if (!window.confirm('确定清空本地语音缓存吗？提示语设置不会受影响。')) return;
        }
        setBusy('cache');
        setSaveText('正在清空缓存…');
        postJson('/cache/clear', {})
          .then(function (data) {
            if (!mountedRef.current) return;
            setCache(data.cache || {});
            setSaveText('本地语音缓存已清空。');
            setPreviewStatus('');
          })
          .catch(function (error) {
            if (!mountedRef.current) return;
            setSaveText('清空缓存失败：' + friendlyError(error));
          })
          .finally(function () {
            if (mountedRef.current) setBusy('');
          });
      }

      var secondary = 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.95))';
      var primary = 'var(--dsw-alias-label-primary, inherit)';
      var border = 'var(--dsw-alias-border-primary, rgba(127,127,127,0.28))';
      var fill = 'var(--dsw-alias-fill-secondary, rgba(127,127,127,0.08))';
      var brand = 'var(--dsw-alias-brand-primary, #4d6bfe)';

      var buttonStyle = {
        appearance: 'none',
        border: '1px solid ' + border,
        background: fill,
        color: primary,
        borderRadius: '8px',
        padding: '7px 13px',
        fontSize: '13px',
        fontWeight: 600,
        cursor: busy ? 'default' : 'pointer',
        opacity: busy ? 0.65 : 1,
        fontFamily: 'inherit',
        whiteSpace: 'nowrap',
      };
      var smallButtonStyle = Object.assign({}, buttonStyle, {
        padding: '6px 10px',
        fontSize: '12px',
        fontWeight: 500,
      });
      var inputStyle = {
        boxSizing: 'border-box',
        width: '100%',
        border: '1px solid ' + border,
        background: fill,
        color: primary,
        borderRadius: '8px',
        padding: '8px 10px',
        fontSize: '13px',
        fontFamily: 'inherit',
      };
      var sectionStyle = {
        display: 'flex',
        flexDirection: 'column',
        gap: '10px',
        padding: '14px',
        border: '1px solid ' + border,
        borderRadius: '12px',
        background: 'var(--dsw-alias-fill-tertiary, rgba(127,127,127,0.035))',
      };
      var headingStyle = { fontSize: '14px', fontWeight: 600 };
      var noteStyle = { fontSize: '12px', color: secondary, lineHeight: 1.6 };

      if (loadError && !settings) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '8px 0', maxWidth: '620px' } },
          h('div', { style: { fontSize: '13px', color: primary } }, '读取设置失败：' + loadError),
          h(
            'button',
            {
              type: 'button',
              onClick: loadSettings,
              style: Object.assign({}, buttonStyle, { cursor: 'pointer', opacity: 1, alignSelf: 'flex-start' }),
            },
            '重试',
          ),
        );
      }

      if (!settings) {
        return h('div', { style: { padding: '8px 0', fontSize: '13px', color: secondary } }, '正在读取设置…');
      }

      var percent = Math.round(settings.volume * 100);
      var voiceOptions = voices.slice();
      if (settings.voice && !voiceOptions.some(function (voice) { return voice.id === settings.voice; })) {
        voiceOptions.push({ id: settings.voice, label: settings.voice });
      }

      var toggleNodes = TOGGLES.map(function (item) {
        return h(Toggle, {
          key: item.key,
          label: item.label,
          checked: settings[item.key],
          onChange: function (checked) {
            handleToggle(item.key, checked);
          },
        });
      });

      var cueNodes = CUE_FIELDS.map(function (field) {
        return h(
          'div',
          { key: field.key, style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
          h('label', { style: { fontSize: '12px', color: secondary } }, field.label),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
            h('input', {
              type: 'text',
              value: settings[field.key],
              maxLength: textMaxChars,
              placeholder: field.placeholder,
              onChange: function (event) {
                handleTextChange(field.key, event.target.value);
              },
              onBlur: function () {
                handleTextBlur(field.key);
              },
              style: Object.assign({}, inputStyle, { flex: 1, minWidth: '0' }),
            }),
            h(
              'button',
              {
                type: 'button',
                onClick: function () {
                  handlePreview(field.key);
                },
                disabled: Boolean(busy),
                'aria-label': '试听' + field.label,
                style: smallButtonStyle,
              },
              busy === field.key ? '试听中…' : '试听',
            ),
          ),
          h('div', { style: noteStyle }, field.hint),
        );
      });

      var numberNodes = NUMBER_FIELDS.map(function (field) {
        var draft = numberDrafts[field.key] !== undefined ? numberDrafts[field.key] : String(settings[field.key]);
        return h(
          'label',
          {
            key: field.key,
            style: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: secondary },
          },
          field.label,
          h('input', {
            type: 'number',
            min: field.min,
            max: field.max,
            step: field.step,
            value: draft,
            onChange: function (event) {
              handleNumberChange(field.key, event.target.value);
            },
            onBlur: function () {
              handleNumberBlur(field);
            },
            style: inputStyle,
          }),
          h('span', { style: { fontSize: '11px', color: secondary } }, field.hint),
        );
      });

      var voiceNodes = voiceOptions.map(function (voice) {
        return h('option', { key: voice.id, value: voice.id }, voice.label);
      });

      var cacheNote = settings.cacheEnabled
        ? '缓存已开启'
        : '缓存已关闭（已有缓存仍可清空）';

      return h(
        'div',
        {
          style: {
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
            maxWidth: '620px',
            padding: '4px 0',
            color: primary,
            fontSize: '13px',
          },
        },
        h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '15px', fontWeight: 600 } }, '语音提示'),
          h(
            'div',
            { style: noteStyle },
            '在需要你授权、需要你选择、任务完成或出错时，用官方语音合成念一句很短的提示；只念简短提示，不朗读整段回复。官方朗读按钮不受影响。',
          ),
          saveText ? h('div', { style: { fontSize: '12px', color: secondary } }, saveText) : null,
          previewStatus ? h('div', { style: { fontSize: '12px', color: secondary, lineHeight: 1.6 } }, previewStatus) : null,
        ),
        h(
          'div',
          { style: sectionStyle },
          h('div', { style: headingStyle }, '提示音量'),
          h('div', { style: noteStyle }, '调整授权、提问、任务完成和出错时的提示音量；只影响本插件，不影响官方朗读按钮。'),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '14px' } },
            h(
              'span',
              {
                'aria-live': 'polite',
                style: {
                  minWidth: '56px',
                  fontSize: '26px',
                  fontWeight: 700,
                  lineHeight: 1,
                  fontVariantNumeric: 'tabular-nums',
                },
              },
              percent + '%',
            ),
            h('input', {
              type: 'range',
              min: 0,
              max: 100,
              step: 1,
              value: percent,
              'aria-label': '提示音量',
              'aria-valuetext': percent + '%',
              onChange: handleVolumeChange,
              onPointerUp: handleVolumeCommit,
              onKeyUp: handleVolumeCommit,
              onBlur: handleVolumeCommit,
              style: {
                flex: 1,
                minWidth: '160px',
                accentColor: brand,
                cursor: 'pointer',
              },
            }),
          ),
          h(
            'div',
            {
              style: {
                display: 'flex',
                justifyContent: 'space-between',
                fontSize: '12px',
                color: secondary,
                marginTop: '-6px',
              },
            },
            h('span', null, '0% 静音'),
            h('span', null, '100% 最大'),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                onClick: function () {
                  handlePreview('volume');
                },
                disabled: Boolean(busy),
                'aria-label': '试听当前音量',
                style: buttonStyle,
              },
              busy === 'volume' ? '正在试听…' : '试听当前音量',
            ),
            h('span', { style: { fontSize: '12px', color: secondary } }, '松开滑块后自动保存，试听会朗读“当前音量百分之X”。'),
          ),
        ),
        h(
          'div',
          { style: sectionStyle },
          h('div', { style: headingStyle }, '提醒开关'),
          h('div', { style: noteStyle }, '关闭某项后，对应场景不再发出声音；试听按钮仍可使用。'),
          toggleNodes,
        ),
        h(
          'div',
          { style: sectionStyle },
          h('div', { style: headingStyle }, '提示语'),
          h('div', { style: noteStyle }, '可以改成你习惯的句子，最多 ' + textMaxChars + ' 个字符；留空会恢复默认句。修改后离开输入框即自动保存。'),
          cueNodes,
        ),
        h(
          'div',
          { style: sectionStyle },
          h('div', { style: headingStyle }, '完成播报方式'),
          h('div', { style: noteStyle }, '选择任务完成时朗读什么内容。'),
          h(
            'select',
            {
              value: settings.completionMode,
              onChange: function (event) {
                handleSelect('completionMode', event.target.value);
              },
              'aria-label': '完成播报方式',
              style: Object.assign({}, inputStyle, { cursor: 'pointer' }),
            },
            h('option', { value: 'digest' }, '朗读 AI 总结（推荐）'),
            h('option', { value: 'first' }, '朗读最终回复第一句（截取）'),
            h('option', { value: 'fixed' }, '只念固定完成句'),
            h('option', { value: 'off' }, '不播报完成'),
          ),
          h(
            'div',
            { style: noteStyle },
            '“AI 总结”会在任务完成时调用当前会话的模型，把最终回复压缩成一句完整、适合朗读的摘要；摘要超过字数限制时会重新压缩，不会用省略号截断。模型不可用或失败时，只念固定完成句。',
          ),
          h('label', { style: { fontSize: '12px', color: secondary, marginTop: '4px' } }, '音色'),
          h(
            'select',
            {
              value: settings.voice,
              onChange: function (event) {
                handleSelect('voice', event.target.value);
              },
              'aria-label': '音色',
              style: Object.assign({}, inputStyle, { cursor: 'pointer' }),
            },
            h(
              'option',
              { value: '' },
              '跟随官方朗读设置' + (defaultVoice ? '（当前：' + labelForVoice(defaultVoice, voices) + '）' : ''),
            ),
            voiceNodes,
          ),
          h('div', { style: noteStyle }, '音色只能从官方实际提供的列表中选择；留空跟随官方朗读设置。'),
        ),
        h(
          'details',
          { style: Object.assign({}, sectionStyle, { padding: '12px 14px' }) },
          h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600 } }, '高级设置'),
          h(
            'div',
            {
              style: {
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: '10px',
                marginTop: '10px',
              },
            },
            numberNodes,
          ),
        ),
        h(
          'div',
          { style: sectionStyle },
          h('div', { style: headingStyle }, '本地语音缓存'),
          h(
            'div',
            { style: noteStyle },
            '只缓存固定提示语和音量试听；相同文字、音色和语音服务再次使用时直接播放，不再调用官方语音合成。AI 摘要等动态内容不缓存。缓存不保存文字，音量变化不会让缓存失效。',
          ),
          h(Toggle, {
            label: '启用本地语音缓存',
            checked: settings.cacheEnabled,
            onChange: function (checked) {
              handleToggle('cacheEnabled', checked);
            },
          }),
          h(
            'div',
            { style: { fontSize: '12px', color: secondary } },
            '已缓存 ' + (cache.entries || 0) + ' 条，占用 ' + formatBytes(cache.bytes || 0) + ' / ' + formatBytes(cache.limitBytes || 0),
          ),
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' } },
            h(
              'button',
              {
                type: 'button',
                onClick: handleClearCache,
                disabled: Boolean(busy) || !(cache.entries > 0),
                style: Object.assign({}, buttonStyle, {
                  cursor: busy || !(cache.entries > 0) ? 'default' : 'pointer',
                  opacity: busy || !(cache.entries > 0) ? 0.5 : 1,
                }),
              },
              busy === 'cache' ? '正在清空…' : '清空本地缓存',
            ),
            h('span', { style: { fontSize: '12px', color: secondary } }, cacheNote),
          ),
        ),
      );
    }

    function apply(ctx) {
      ctx.slots.inject('plugins.bundle.config', function () {
        return ctx.slots.register(
          {
            name: 'plugins.bundle.config',
            key: 'dsh-voice-hints',
          },
          VoiceHintsSettings,
        );
      });
    }

    exports.apply = apply;
    return module.exports;
  },
});
