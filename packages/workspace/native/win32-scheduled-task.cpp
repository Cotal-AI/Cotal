// One task of the Task Scheduler's root folder, for win32-process.c. It asks the scheduler's documented
// COM interface (taskschd.h) and changes nothing. Built as C++20 with the SDK's own headers.
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#define NAPI_VERSION 8
#include <windows.h>
#include <sddl.h>
#include <taskschd.h>
#include <wrl/client.h>
#include <node_api.h>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;

namespace {

struct Failure { const char *step; HRESULT code; };

void need(HRESULT result, const char *step) {
  if (FAILED(result)) throw Failure{ step, result };
}

void need(napi_status status) {
  if (status != napi_ok) throw Failure{ "building the answer", E_FAIL };
}

// The COM apartment of this thread. Every interface pointer has to be gone before it ends. Where the thread is in one of the other kind
// already, that one serves too, and it is not this code's to end.
struct Apartment {
  const HRESULT entered = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  Apartment() { if (entered != RPC_E_CHANGED_MODE) need(entered, "CoInitializeEx"); }
  ~Apartment() { if (SUCCEEDED(entered)) CoUninitialize(); }
  Apartment(const Apartment &) = delete;
  Apartment &operator=(const Apartment &) = delete;
};

struct Text {
  BSTR value = nullptr;
  Text() = default;
  explicit Text(const std::wstring &text) : value(SysAllocStringLen(text.data(), static_cast<UINT>(text.size()))) {
    if (value == nullptr) throw Failure{ "SysAllocStringLen", E_OUTOFMEMORY };
  }
  ~Text() { SysFreeString(value); }
  Text(const Text &) = delete;
  Text &operator=(const Text &) = delete;
};

// A text property. Windows gives no text at all for an empty one.
template <class Source>
std::wstring text_of(Source *source, HRESULT (STDMETHODCALLTYPE Source::*get)(BSTR *), const char *step) {
  Text text;
  need((source->*get)(&text.value), step);
  return text.value == nullptr ? std::wstring() : std::wstring(text.value, SysStringLen(text.value));
}

// The SID of the account a task runs as. Windows gives that account as its SID or as its name.
std::wstring sid_of(const std::wstring &user) {
  if (user.compare(0, 4, L"S-1-") == 0) return user;
  if (user.empty()) throw Failure{ "naming the account of the task", E_INVALIDARG };
  BYTE sid[SECURITY_MAX_SID_SIZE];
  wchar_t domain[256];
  DWORD size = sizeof(sid), length = 256;
  SID_NAME_USE use;
  if (!LookupAccountNameW(nullptr, user.c_str(), sid, &size, domain, &length, &use)) throw Failure{ "LookupAccountName", HRESULT_FROM_WIN32(GetLastError()) };
  wchar_t *text = nullptr;
  if (!ConvertSidToStringSidW(sid, &text)) throw Failure{ "ConvertSidToStringSid", HRESULT_FROM_WIN32(GetLastError()) };
  std::wstring result(text);
  LocalFree(text);
  return result;
}

struct Run {
  std::wstring id;
  DWORD pid = 0, session = 0;
};

struct Task {
  std::wstring execute, arguments, working_directory, user, time_limit;
  std::vector<Run> runs;
  TASK_STATE state = TASK_STATE_UNKNOWN;
  long actions = 0, triggers = 0;
  int restarts = 0;
  TASK_ACTION_TYPE action = TASK_ACTION_EXEC;
  TASK_INSTANCES_POLICY policy = TASK_INSTANCES_PARALLEL;
  TASK_LOGON_TYPE logon = TASK_LOGON_NONE;
  TASK_RUNLEVEL_TYPE level = TASK_RUNLEVEL_LUA;
  VARIANT_BOOL enabled = VARIANT_FALSE, on_demand = VARIANT_FALSE;
};

// False only when Windows says that there is no such task. Every other failure is no answer.
bool read_task(const std::wstring &name, Task &found) {
  const Apartment apartment;
  const VARIANT none{};
  ComPtr<ITaskService> service;
  need(CoCreateInstance(__uuidof(TaskScheduler), nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&service)), "starting its client");
  need(service->Connect(none, none, none, none), "Connect");
  ComPtr<ITaskFolder> root;
  need(service->GetFolder(Text(L"\\").value, &root), "GetFolder");
  ComPtr<IRegisteredTask> task;
  const HRESULT asked = root->GetTask(Text(name).value, &task);
  if (asked == HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND)) return false;
  need(asked, "GetTask");
  need(task->get_State(&found.state), "State");
  need(task->get_Enabled(&found.enabled), "Enabled");

  ComPtr<IRunningTaskCollection> running;
  long count = 0;
  need(task->GetInstances(0, &running), "GetInstances");
  need(running->get_Count(&count), "the number of instances");
  for (long i = 1; i <= count; i++) {
    VARIANT index{};
    index.vt = VT_I4;
    index.lVal = i;
    ComPtr<IRunningTask> instance;
    Run run;
    need(running->get_Item(index, &instance), "an instance");
    need(instance->get_EnginePID(&run.pid), "EnginePID");
    run.id = text_of(instance.Get(), &IRunningTask::get_InstanceGuid, "InstanceGuid");
    // Session 0 also stands for a process that is gone. No person's session has that number.
    if (!ProcessIdToSessionId(run.pid, &run.session)) run.session = 0;
    found.runs.push_back(run);
  }

  ComPtr<ITaskDefinition> definition;
  ComPtr<IPrincipal> principal;
  ComPtr<ITriggerCollection> triggers;
  ComPtr<ITaskSettings> settings;
  ComPtr<IActionCollection> actions;
  ComPtr<IAction> action;
  ComPtr<IExecAction> program;
  need(task->get_Definition(&definition), "Definition");
  need(definition->get_Principal(&principal), "Principal");
  found.user = sid_of(text_of(principal.Get(), &IPrincipal::get_UserId, "UserId"));
  need(principal->get_LogonType(&found.logon), "LogonType");
  need(principal->get_RunLevel(&found.level), "RunLevel");
  need(definition->get_Triggers(&triggers), "Triggers");
  need(triggers->get_Count(&found.triggers), "the number of triggers");
  need(definition->get_Settings(&settings), "Settings");
  need(settings->get_RestartCount(&found.restarts), "RestartCount");
  need(settings->get_MultipleInstances(&found.policy), "MultipleInstances");
  need(settings->get_AllowDemandStart(&found.on_demand), "AllowDemandStart");
  found.time_limit = text_of(settings.Get(), &ITaskSettings::get_ExecutionTimeLimit, "ExecutionTimeLimit");
  need(definition->get_Actions(&actions), "Actions");
  need(actions->get_Count(&found.actions), "the number of actions");
  need(actions->get_Item(1, &action), "the first action");
  need(action->get_Type(&found.action), "the type of the first action");
  // An action that is no program has no command. The caller compares the empty texts and refuses the task.
  if (SUCCEEDED(action.As(&program))) {
    found.execute = text_of(program.Get(), &IExecAction::get_Path, "Path");
    found.arguments = text_of(program.Get(), &IExecAction::get_Arguments, "Arguments");
    found.working_directory = text_of(program.Get(), &IExecAction::get_WorkingDirectory, "WorkingDirectory");
  }
  return true;
}

// An instance can end after Windows listed it and before it is asked for its process. Windows then answers that it isn't running, which
// says nothing about the task, so the task is read again from the start.
bool read_task_between_ends(const std::wstring &name, Task &found) {
  for (int left = 20;; left--) {
    try {
      found = Task{};
      return read_task(name, found);
    } catch (const Failure &failure) {
      if (failure.code != SCHED_E_TASK_NOT_RUNNING || left == 0) throw;
    }
    Sleep(50);
  }
}

napi_value text_value(napi_env env, const std::wstring &text) {
  napi_value value;
  need(napi_create_string_utf16(env, reinterpret_cast<const char16_t *>(text.data()), text.size(), &value));
  return value;
}

napi_value number_value(napi_env env, int64_t number) {
  napi_value value;
  need(napi_create_int64(env, number, &value));
  return value;
}

napi_value truth_value(napi_env env, VARIANT_BOOL truth) {
  napi_value value;
  need(napi_get_boolean(env, truth != VARIANT_FALSE, &value));
  return value;
}

napi_value task_value(napi_env env, const Task &task) {
  static const wchar_t *const states[] = { L"Unknown", L"Disabled", L"Queued", L"Ready", L"Running" };
  if (task.state < 0 || task.state >= static_cast<int>(sizeof(states) / sizeof(states[0]))) throw Failure{ "State", E_UNEXPECTED };
  napi_value result, runs;
  need(napi_create_object(env, &result));
  need(napi_create_array_with_length(env, task.runs.size(), &runs));
  const auto set = [&](napi_value object, const char *name, napi_value value) { need(napi_set_named_property(env, object, name, value)); };
  for (uint32_t i = 0; i < task.runs.size(); i++) {
    napi_value run;
    need(napi_create_object(env, &run));
    set(run, "pid", number_value(env, task.runs[i].pid));
    set(run, "id", text_value(env, task.runs[i].id));
    set(run, "session", number_value(env, task.runs[i].session));
    need(napi_set_element(env, runs, i, run));
  }
  const auto put = [&](const char *name, napi_value value) { set(result, name, value); };
  put("state", text_value(env, states[task.state]));
  put("enabled", truth_value(env, task.enabled));
  put("instances", number_value(env, static_cast<int64_t>(task.runs.size())));
  put("runs", runs);
  put("triggers", number_value(env, task.triggers));
  put("restartCount", number_value(env, task.restarts));
  put("multipleInstances", number_value(env, task.policy));
  put("executionTimeLimit", text_value(env, task.time_limit));
  put("allowDemandStart", truth_value(env, task.on_demand));
  put("actions", number_value(env, task.actions));
  put("actionType", number_value(env, task.action));
  put("execute", text_value(env, task.execute));
  put("arguments", text_value(env, task.arguments));
  put("workingDirectory", text_value(env, task.working_directory));
  put("userId", text_value(env, task.user));
  put("logonType", number_value(env, task.logon));
  put("runLevel", number_value(env, task.level));
  return result;
}

}  // namespace

// scheduledTask(name): the task, or undefined when there is none.
extern "C" napi_value cotal_scheduled_task(napi_env env, napi_callback_info info) {
  char message[160] = "Task Scheduler could not be read";
  try {
    size_t argc = 1, length = 0;
    napi_value arg, result;
    if (napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr) != napi_ok || argc != 1 ||
        napi_get_value_string_utf16(env, arg, nullptr, 0, &length) != napi_ok || length == 0) throw Failure{ "naming the task", E_INVALIDARG };
    std::wstring name(length, L'\0');
    need(napi_get_value_string_utf16(env, arg, reinterpret_cast<char16_t *>(name.data()), length + 1, &length));
    // A name only. One with a separator would lead into another folder, and Windows would read one only up to its zero character.
    if (name.find_first_of(L"\\/\0", 0, 3) != std::wstring::npos) throw Failure{ "naming the task", E_INVALIDARG };
    Task task;
    if (read_task_between_ends(name, task)) return task_value(env, task);
    need(napi_get_undefined(env, &result));
    return result;
  } catch (const Failure &failure) {
    std::snprintf(message, sizeof(message), "Task Scheduler: %s failed (HRESULT 0x%08lX)", failure.step, static_cast<unsigned long>(failure.code));
  } catch (const std::exception &) {
    // Out of memory. The message above says all there is to say.
  }
  napi_throw_error(env, nullptr, message);
  return nullptr;
}
