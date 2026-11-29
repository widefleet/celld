//! Cross-request promise following and settlement. V8 calls into the host
//! only on a foreign promise. A waiter is a real native operation on the
//! following request, so cancellation and the hung-event check work as usual.
use super::*;
use std::{ffi::c_void, ptr::NonNull};

unsafe extern "C" {
    fn v8__Workerd__Configure(modern: bool);
    fn v8__Workerd__Enter(tag: &v8::Object) -> NonNull<c_void>;
    fn v8__Workerd__Leave(scope: NonNull<c_void>);
    fn v8__Workerd__Copy(ptr: NonNull<c_void>) -> NonNull<c_void>;
    fn v8__Workerd__Resume(ptr: NonNull<c_void>, promise: &v8::Promise, value: &v8::Value);
    fn v8__Workerd__Delete(ptr: NonNull<c_void>);
}

pub(super) fn configure(_scope: &mut v8::PinScope, modern: bool) {
    unsafe { v8__Workerd__Configure(modern) }
}

pub(super) struct TagScope(NonNull<c_void>);
impl Drop for TagScope {
    fn drop(&mut self) {
        unsafe { v8__Workerd__Leave(self.0) };
    }
}

pub(super) fn enter(scope: &mut v8::PinScope, owner: &IoContext, id: u64) -> Option<TagScope> {
    let tags = owner.promise_tag.as_ref()?;
    let global = tags.get_or_init(|| {
        let state = actor_runtime_state(scope);
        let handlers = state.promise_handlers.get_or_init(|| {
            let follow = v8::Function::new(scope, follow).unwrap();
            let defer = v8::Function::new(scope, defer).unwrap();
            [
                v8::Global::new(scope, follow),
                v8::Global::new(scope, defer),
            ]
        });
        let follow = v8::Local::new(scope, &handlers[0]);
        let defer = v8::Local::new(scope, &handlers[1]);
        let owner = v8::BigInt::new_from_u64(scope, id);
        let tag = v8::Array::new_with_elements(scope, &[owner.into(), follow.into(), defer.into()]);
        v8::Global::new(scope, tag)
    });
    let tag = v8::Local::new(scope, global);
    Some(TagScope(unsafe { v8__Workerd__Enter(&tag) }))
}

pub(super) enum Completion {
    Resolve(v8::Global<v8::PromiseResolver>),
    Follow {
        resolver: v8::Global<v8::PromiseResolver>,
        source: v8::Global<v8::Promise>,
        signal: Option<tokio::sync::oneshot::Sender<()>>,
    },
    Settle(Arc<SettlementBatch>),
}

pub(super) type SettlementBatch = Mutex<Vec<Settlement>>;

pub(super) struct Settlement {
    callback: NonNull<c_void>,
    promise: v8::Global<v8::Promise>,
    value: v8::Global<v8::Value>,
}

// The callback owns just V8's fulfillment/rejection discriminator. V8 heap
// references travel as shared-isolate Globals. Only the owning driver's
// locked turn invokes the callback. Cancellation can release it on any thread.
unsafe impl Send for Settlement {}
impl Drop for Settlement {
    fn drop(&mut self) {
        unsafe { v8__Workerd__Delete(self.callback) }
    }
}

impl Completion {
    pub(super) fn run<'s>(
        self,
        scope: &mut v8::PinScope<'s, '_>,
    ) -> Option<v8::Local<'s, v8::PromiseResolver>> {
        match self {
            Self::Resolve(resolver) => Some(v8::Local::new(scope, resolver)),
            Self::Settle(batch) => {
                // workerd takes all queued actions before running the microtask
                // checkpoint. A handler on the first must observe the reactions
                // of later actions already queued by the same foreign turn.
                let actions = std::mem::take(&mut *batch.lock().unwrap());
                for action in actions {
                    let promise = v8::Local::new(scope, &action.promise);
                    let value = v8::Local::new(scope, &action.value);
                    unsafe { v8__Workerd__Resume(action.callback, &promise, &value) };
                }
                None
            }
            Self::Follow {
                resolver, source, ..
            } => {
                let resolver = v8::Local::new(scope, resolver);
                let source = v8::Local::new(scope, source);
                match source.state() {
                    v8::PromiseState::Pending => {
                        let message = v8::String::new(scope, "This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag, a promise can only settle in the request that created it, and settling it after that request ends is dropped.").unwrap();
                        let error = v8::Exception::error(scope, message);
                        resolver.reject(scope, error);
                    }
                    _ => {
                        resolver.resolve(scope, source.into());
                    }
                }
                None
            }
        }
    }
}

fn signal(
    scope: &mut v8::PinScope,
    args: v8::FunctionCallbackArguments,
    _: v8::ReturnValue<v8::Value>,
) {
    let id = args.data().try_cast::<v8::BigInt>().unwrap().u64_value().0;
    if let Some(Completion::Follow { signal, .. }) = actor_runtime_state(scope)
        .promises
        .lock()
        .unwrap()
        .get_mut(&id)
    {
        if let Some(tx) = signal.take() {
            let _ = tx.send(());
        }
    }
}

fn follow<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    args: v8::FunctionCallbackArguments<'s>,
    mut rv: v8::ReturnValue<v8::Value>,
) {
    let state = actor_runtime_state(scope);
    let Some(waiter) = CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .and_then(|ctx| ctx.continuation_id())
    }) else {
        let message = v8::String::new(scope, "Unable to wait on a promise created within a request when not running within a request.").unwrap();
        let error = v8::Exception::error(scope, message);
        scope.throw_exception(error);
        return;
    };
    let parent = args.get(0).try_cast::<v8::BigInt>().unwrap().u64_value().0;
    let source = args.get(1).try_cast::<v8::Promise>().unwrap();
    let (tx, rx) = tokio::sync::oneshot::channel();
    let retirement = state
        .modern_promises
        .then(|| state.io_context(parent).and_then(|ctx| ctx.retirement()));
    let before = asyncrt::spawn_count();
    let id = asyncrt::enqueue(async move {
        match retirement {
            None => {
                let _ = rx.await;
            }
            Some(None) => {}
            Some(Some(mut retired)) => {
                crate::asyncrt::select! {
                    _ = rx => {},
                    _ = retired.changed() => {},
                }
            }
        }
        Ok(String::new())
    });
    asyncrt::attribute_spawns(before, waiter);
    let resolver = v8::PromiseResolver::new(scope).unwrap();
    let notify_id = v8::BigInt::new_from_u64(scope, id);
    let notify = v8::Function::builder(signal)
        .data(notify_id.into())
        .build(scope)
        .unwrap();
    state.promises.lock().unwrap().insert(
        id,
        Completion::Follow {
            resolver: v8::Global::new(scope, resolver),
            source: v8::Global::new(scope, source),
            signal: Some(tx),
        },
    );
    if source.then2(scope, notify, notify).is_some() {
        rv.set(resolver.get_promise(scope).into());
    } else {
        // Attaching a reaction can throw (e.g. a custom species). Dropping
        // its sender wakes the unused host operation and releases the source.
        state.promises.lock().unwrap().remove(&id);
    }
}

fn warn_retired_owner(scope: &mut v8::PinScope) {
    if !CURRENT.with(|current| {
        current
            .borrow()
            .as_ref()
            .is_some_and(|ctx| ctx.continuation_id().is_some())
    }) {
        return;
    }
    let message = concat!(
        "A promise was resolved or rejected from a different request context than the one it was ",
        "created in. However, the creating request has already been completed or canceled. ",
        "Continuations for that request are unlikely to run safely and have been canceled. ",
        "If this behavior breaks your worker, consider setting the ",
        "`no_handle_cross_request_promise_resolution` compatibility flag for your worker."
    );
    let message = v8::String::new(scope, message).unwrap();
    let error = v8::Exception::error(scope, message).cast::<v8::Object>();
    let name = v8::String::new(scope, "name").unwrap();
    let warning = v8::String::new(scope, "Warning").unwrap();
    if error.set(scope, name.into(), warning.into()).is_none() {
        return;
    }
    let stack = v8::String::new(scope, "stack").unwrap();
    if let Some(stack) = error
        .get(scope, stack.into())
        .and_then(|stack| stack.to_string(scope))
    {
        tracing::warn!(target: "cell_console", "{}", stack.to_rust_string_lossy(scope));
    }
}

fn defer<'s>(
    scope: &mut v8::PinScope<'s, '_>,
    args: v8::FunctionCallbackArguments<'s>,
    _: v8::ReturnValue<v8::Value>,
) {
    let state = actor_runtime_state(scope);
    let owner = args.get(0).try_cast::<v8::BigInt>().unwrap().u64_value().0;
    let Some(target) = state
        .io_context(owner)
        .filter(|ctx| ctx.accepts_handed_ops())
    else {
        warn_retired_owner(scope);
        return;
    };
    let promise = args.get(1).try_cast::<v8::Promise>().unwrap();
    let callback = NonNull::new(args.get(3).try_cast::<v8::External>().unwrap().value()).unwrap();
    let action = Settlement {
        callback: unsafe { v8__Workerd__Copy(callback) },
        promise: v8::Global::new(scope, promise),
        value: v8::Global::new(scope, args.get(2)),
    };
    let mut pending = target.settlement_batch.lock().unwrap();
    if let Some(batch) = pending.upgrade() {
        batch.lock().unwrap().push(action);
        return;
    }
    let batch = Arc::new(Mutex::new(vec![action]));
    *pending = Arc::downgrade(&batch);
    let before = asyncrt::spawn_count();
    let id = asyncrt::enqueue(async { Ok(String::new()) });
    asyncrt::attribute_spawns(before, owner);
    state
        .promises
        .lock()
        .unwrap()
        .insert(id, Completion::Settle(batch));
}
