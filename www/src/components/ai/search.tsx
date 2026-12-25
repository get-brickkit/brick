"use client";
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type SyntheticEvent,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import {
  Loader2,
  MessageCircleIcon,
  RefreshCw,
  SearchIcon,
  Send,
  X,
} from "lucide-react";
import { cn } from "cn";
import { trackEvent } from "@/lib/analytics";
import { buttonVariants } from "../ui/button";
import { useChat, type UseChatHelpers } from "@ai-sdk/react";
import {
  DefaultChatTransport,
  type Tool,
  type UIMessage,
  type UIToolInvocation,
} from "ai";
import { Markdown } from "../markdown";
import { chatFailure, MAX_QUESTION, messagesToSend } from "@/lib/chat-limits";

export type ChatUIMessage = UIMessage<
  never,
  {
    client: {
      location: string;
    };
  }
>;

export type SearchTool = Tool<{ query: string; limit: number }>;

const Context = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
  chat: UseChatHelpers<ChatUIMessage>;
} | null>(null);

function AISearchPanelHeader() {
  const { setOpen } = use(Context)!;

  return (
    <div className="sticky top-0 flex items-start gap-2 border rounded-xl bg-fd-secondary text-fd-secondary-foreground shadow-sm">
      <div className="px-3 py-2 flex-1">
        <p className="text-sm font-medium mb-2">AI Chat</p>
        <p className="text-xs text-fd-muted-foreground">
          AI can be inaccurate, please verify the answers.
        </p>
      </div>

      <button
        aria-label="Close"
        tabIndex={-1}
        className={cn(
          buttonVariants({
            size: "icon-sm",
            variant: "ghost",
            className: "text-fd-muted-foreground rounded-full",
          }),
        )}
        onClick={() => setOpen(false)}
      >
        <X />
      </button>
    </div>
  );
}

function AISearchInputActions() {
  const { messages, status, setMessages, regenerate } = useChatContext();
  const isLoading = status === "streaming";

  if (messages.length === 0) return null;

  return (
    <>
      {!isLoading && messages.at(-1)?.role === "assistant" && (
        <button
          type="button"
          className={cn(
            buttonVariants({
              variant: "secondary",
              size: "sm",
              className: "rounded-full gap-1.5",
            }),
          )}
          onClick={() => regenerate()}
        >
          <RefreshCw className="size-4" />
          Retry
        </button>
      )}
      <button
        type="button"
        className={cn(
          buttonVariants({
            variant: "secondary",
            size: "sm",
            className: "rounded-full",
          }),
        )}
        onClick={() => setMessages([])}
      >
        Clear Chat
      </button>
    </>
  );
}

const StorageKeyInput = "__ai_search_input";
function AISearchInput() {
  const { status, sendMessage, stop } = useChatContext();
  const [input, setInput] = useState(
    () => localStorage.getItem(StorageKeyInput) ?? "",
  );
  const isLoading = status === "streaming" || status === "submitted";
  const length = input.trim().length;
  const tooLong = length > MAX_QUESTION;
  const onStart = (e?: SyntheticEvent) => {
    e?.preventDefault();
    const message = input.trim();
    if (message.length === 0 || tooLong) return;

    trackEvent("ask-ai-message");
    void sendMessage({
      role: "user",
      parts: [
        {
          type: "data-client",
          data: {
            location: location.href.slice(0, 2_000),
          },
        },
        {
          type: "text",
          text: message,
        },
      ],
    });
    setInput("");
    localStorage.removeItem(StorageKeyInput);
  };

  useEffect(() => {
    if (isLoading) document.getElementById("nd-ai-input")?.focus();
  }, [isLoading]);

  return (
    <form className="flex flex-wrap items-start pe-2" onSubmit={onStart}>
      <Input
        value={input}
        placeholder={isLoading ? "AI is answering..." : "Ask a question"}
        autoFocus
        className="p-3"
        disabled={status === "streaming" || status === "submitted"}
        aria-label="Your question"
        aria-invalid={tooLong}
        aria-describedby={tooLong ? "nd-ai-limit" : undefined}
        onChange={(e) => {
          setInput(e.target.value);
          localStorage.setItem(StorageKeyInput, e.target.value);
        }}
        onKeyDown={(event) => {
          if (!event.shiftKey && event.key === "Enter") {
            onStart(event);
          }
        }}
      />
      {isLoading ? (
        <button
          key="bn"
          type="button"
          className={cn(
            buttonVariants({
              variant: "secondary",
              className: "transition-all rounded-full mt-2 gap-2",
            }),
          )}
          onClick={stop}
        >
          <Loader2 className="size-4 animate-spin text-fd-muted-foreground" />
          Abort Answer
        </button>
      ) : (
        <button
          key="bn"
          type="submit"
          aria-label="Send"
          className={cn(
            buttonVariants({
              variant: "default",
              className: "transition-all rounded-full mt-2",
            }),
          )}
          disabled={input.length === 0 || tooLong}
        >
          <Send className="size-4" />
        </button>
      )}
      {/* The region stays, and only its first text is read: the count changes with every key. */}
      <p
        id="nd-ai-limit"
        role="status"
        className="w-full px-3 text-xs text-fd-error"
      >
        {tooLong && (
          <span className="flex justify-between gap-2 pb-2">
            Your message is too long. The limit is{" "}
            {MAX_QUESTION.toLocaleString("en")} characters.
            <span aria-hidden="true" className="tabular-nums">
              {length.toLocaleString("en")}
            </span>
          </span>
        )}
      </p>
    </form>
  );
}

function List(props: Omit<ComponentProps<"div">, "dir">) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!containerRef.current) return;
    function callback() {
      const container = containerRef.current;
      if (!container) return;

      container.scrollTo({
        top: container.scrollHeight,
        behavior: "instant",
      });
    }

    const observer = new ResizeObserver(callback);
    callback();

    const element = containerRef.current?.firstElementChild;

    if (element) {
      observer.observe(element);
    }

    return () => {
      observer.disconnect();
    };
  }, []);

  return (
    <div
      ref={containerRef}
      {...props}
      className={cn(
        "fd-scroll-container overflow-y-auto min-w-0 flex flex-col",
        props.className,
      )}
    >
      {props.children}
    </div>
  );
}

function Input(props: ComponentProps<"textarea">) {
  const shared = cn("col-start-1 row-start-1", props.className);

  return (
    <div className="grid flex-1">
      <textarea
        id="nd-ai-input"
        {...props}
        className={cn(
          "resize-none bg-transparent placeholder:text-fd-muted-foreground focus-visible:outline-none",
          shared,
        )}
      />
      {/* Sizes the box to its text, up to a height at which the textarea scrolls. */}
      <div
        className={cn(shared, "break-all invisible max-h-40 overflow-hidden")}
      >
        {`${props.value?.toString() ?? ""}\n`}
      </div>
    </div>
  );
}

const roleName: Record<string, string> = {
  user: "you",
  assistant: "fumadocs",
};

function Message({ message }: { message: ChatUIMessage }) {
  let markdown = "";
  const searchCalls: UIToolInvocation<SearchTool>[] = [];

  for (const part of message.parts ?? []) {
    if (part.type === "text") {
      markdown += part.text;
      continue;
    }

    if (part.type.startsWith("tool-")) {
      const toolName = part.type.slice("tool-".length);
      const p = part as UIToolInvocation<Tool>;

      if (toolName !== "search" || !p.toolCallId) continue;
      searchCalls.push(p);
    }
  }

  return (
    <div>
      <p
        className={cn(
          "mb-1 text-sm font-medium text-fd-muted-foreground",
          message.role === "assistant" && "text-fd-primary",
        )}
      >
        {roleName[message.role] ?? "unknown"}
      </p>
      <div className="prose text-sm">
        <Markdown text={markdown} />
      </div>

      {searchCalls.map((call) => {
        return (
          <div
            key={call.toolCallId}
            className="flex flex-row gap-2 items-center mt-3 rounded-lg border bg-fd-secondary text-fd-muted-foreground text-xs p-2"
          >
            <SearchIcon className="size-4" />
            {call.state === "output-error" || call.state === "output-denied" ? (
              <p className="text-fd-error">
                {call.errorText ?? "Failed to search"}
              </p>
            ) : (
              <p>
                {!call.output
                  ? "Searching…"
                  : `${call.output.length} search results`}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function AISearch({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  const chat = useChat<ChatUIMessage>({
    id: "search",
    transport: new DefaultChatTransport({
      api: "/api/chat",
      fetch: (async (...request: Parameters<typeof fetch>) => {
        const response = await fetch(...request);
        if (!response.ok) throw new Error(chatFailure(response.status));
        return response;
      }) as typeof fetch,
      prepareSendMessagesRequest: ({ messages }) => ({
        body: { messages: messagesToSend(messages) },
      }),
    }),
  });

  useEffect(() => {
    if (open) trackEvent("ask-ai-open");
  }, [open]);

  useHotKey(open, onOpenChange);

  return (
    <Context value={{ chat, open, setOpen: onOpenChange }}>{children}</Context>
  );
}

/** The docs layout positions this; it renders only the chat contents. */
export function AISearchPanel() {
  return (
    <div className="flex size-full flex-col p-3">
      <AISearchPanelHeader />
      <AISearchPanelList />
      <div className="rounded-xl border bg-fd-secondary text-fd-secondary-foreground shadow-sm has-focus-visible:shadow-md">
        <AISearchInput />
        <div className="flex items-center gap-1.5 p-1 empty:hidden">
          <AISearchInputActions />
        </div>
      </div>
    </div>
  );
}

function AISearchPanelList() {
  const chat = useChatContext();
  const messages = chat.messages.filter((msg) => msg.role !== "system");

  return (
    <List
      className="py-4 overscroll-contain flex-1"
      style={{
        maskImage:
          "linear-gradient(to bottom, transparent, white 1rem, white calc(100% - 1rem), transparent 100%)",
      }}
    >
      {messages.length === 0 ? (
        <div className="text-sm text-fd-muted-foreground/80 size-full flex flex-col items-center justify-center text-center gap-2">
          <MessageCircleIcon fill="currentColor" stroke="none" />
          <p>Start a new chat below.</p>
        </div>
      ) : (
        <div className="flex flex-col px-3 gap-4">
          {messages.map((item) => (
            <Message key={item.id} message={item} />
          ))}
          {chat.error && (
            <div
              role="alert"
              className="p-2 bg-fd-secondary text-fd-secondary-foreground border rounded-lg"
            >
              <p className="text-xs text-fd-muted-foreground mb-1">
                Request Failed
              </p>
              <p className="text-sm">{chat.error.message}</p>
            </div>
          )}
        </div>
      )}
    </List>
  );
}

function useHotKey(open: boolean, setOpen: (open: boolean) => void) {
  const onKeyPress = useEffectEvent((e: KeyboardEvent) => {
    if (e.key === "Escape" && open) {
      setOpen(false);
      e.preventDefault();
    }

    if (e.key === "/" && (e.metaKey || e.ctrlKey) && !open) {
      setOpen(true);
      e.preventDefault();
    }
  });

  useEffect(() => {
    window.addEventListener("keydown", onKeyPress);
    return () => window.removeEventListener("keydown", onKeyPress);
  }, []);
}

function useChatContext() {
  return use(Context)!.chat;
}
