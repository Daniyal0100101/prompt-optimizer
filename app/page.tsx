"use client";

import Link from "next/link";
import { useEffect, useState, useRef, useCallback, FormEvent } from "react";
import { Settings, Clock, Grid, List, Plus, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { toast } from "react-hot-toast";
import { decryptSafe, getIV } from "./utils/cryptoUtils";
import { HAS_SECRET_KEY, SECRET_KEY } from "./utils/config";
import { generateSessionName } from "./utils/sessionNaming";
import { getSelectedModel, type ModelId } from "./utils/modelConfig";
import TextareaInput from "./components/ui/TextareaInput";
import QuickPrompts from "./components/ui/QuickPrompts";
import EmptyState from "./components/ui/EmptyState";
import SessionCard from "./components/ui/SessionCard";

// SECRET_KEY is provided via utils/config with a safe fallback warning

// --- Type Definitions ---

interface Session {
  id: string;
  title: string;
  updatedAt: number;
}

// --- Helper Functions ---

const newId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const formatRelativeTime = (timestamp: number): string => {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 30) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString();
};

// --- Main Component ---

export default function Home() {
  const [hasKey, setHasKey] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [homeInput, setHomeInput] = useState("");
  const [isStarting, setIsStarting] = useState(false);
  const [loadingStage, setLoadingStage] = useState("");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [searchFilter, setSearchFilter] = useState("");
  const [selectedModel, setSelectedModel] = useState<ModelId>(
    getSelectedModel()
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const router = useRouter();

  useEffect(() => {
    // Check for API key
    try {
      if (!HAS_SECRET_KEY) {
        localStorage.removeItem("API_KEY");
        setHasKey(false);
      } else {
        const savedKey = localStorage.getItem("API_KEY");
        if (savedKey) {
          const iv = getIV(SECRET_KEY);
          const result = decryptSafe(savedKey, SECRET_KEY, iv);

          if (result.ok && result.plaintext) {
            setHasKey(true);
          } else {
            console.warn("Failed to decrypt API key");
            if (!result.ok) {
              const errorResult = result as { reason?: string };
              console.warn("Reason:", errorResult.reason || "Unknown error");
            }
            setHasKey(false);
          }
        } else {
          setHasKey(false);
        }
      }
    } catch (error) {
      console.error("Error checking API key", error);
      setHasKey(false);
    }

    // Load sessions separately; if parsing fails, do not affect API key
    try {
      const rawSessions = localStorage.getItem("chat_sessions");
      if (rawSessions) {
        setSessions(JSON.parse(rawSessions));
      }
    } catch (error) {
      console.warn("Failed to parse chat_sessions; clearing it.", error);
      localStorage.removeItem("chat_sessions");
    }

    // Load view mode
    try {
      const savedView = localStorage.getItem("view_mode");
      if (savedView === "list" || savedView === "grid") {
        setViewMode(savedView);
      }
    } catch (error) {
      console.warn("Failed to load view_mode", error);
    }

    try {
      setSelectedModel(getSelectedModel());
    } catch (error) {
      console.warn("Failed to load selected model", error);
    }
  }, []);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      const { scrollHeight } = textareaRef.current;
      const newHeight = Math.min(Math.max(scrollHeight, 56), 160);
      textareaRef.current.style.height = `${newHeight}px`;
    }
  }, [homeInput]);

  const persistSessions = useCallback((updatedSessions: Session[]) => {
    // Limit to 50 most recent sessions to prevent LocalStorage quota issues
    const MAX_SESSIONS = 50;
    const cleanedSessions = updatedSessions
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_SESSIONS);

    // Remove old session data from localStorage
    if (updatedSessions.length > MAX_SESSIONS) {
      const removedSessions = updatedSessions.slice(MAX_SESSIONS);
      removedSessions.forEach((session) => {
        try {
          localStorage.removeItem(`chat:${session.id}`);
          localStorage.removeItem(`coaching:${session.id}`);
        } catch (error) {
          console.error("Failed to remove old session", error);
        }
      });
    }

    setSessions(cleanedSessions);
    try {
      localStorage.setItem("chat_sessions", JSON.stringify(cleanedSessions));
    } catch (error) {
      console.error("Failed to save sessions", error);
    }
  }, []);

  const handleStartFromHome = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = homeInput.trim();
    if (!text || isStarting) return;

    if (!hasKey) {
      router.push("/settings");
      return;
    }

    setIsStarting(true);
    setLoadingStage("Preparing your request...");
    const id = newId();

    try {
      const savedKey = localStorage.getItem("API_KEY");
      if (!savedKey) {
        router.push("/settings");
        throw new Error("API key not found in localStorage.");
      }

      setLoadingStage("Validating credentials...");
      const iv = getIV(SECRET_KEY);
      const result = decryptSafe(savedKey, SECRET_KEY, iv);

      if (!result.ok || !result.plaintext) {
        console.error("Failed to decrypt API key:", result);
        toast.error(
          "Invalid or corrupted API key. Please re-enter in settings."
        );
        router.push("/settings");
        return;
      }

      const decryptedKey = result.plaintext;

      setLoadingStage("Analyzing your prompt...");
      await new Promise(resolve => setTimeout(resolve, 400));

      setLoadingStage("Optimizing with AI...");
      const res = await fetch("/api/gemini", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: text,
          model: selectedModel,
          apiKey: decryptedKey,
        }),
      });

      // Gateway errors and timeouts can return a non-JSON body
      const data = await res.json().catch(() => {
        // An unreadable success body is not a result, so do not treat it as one.
        if (res.ok) {
          throw new Error("The server returned an unreadable response.");
        }
        return {};
      });
      if (!res.ok) {
        throw new Error(data?.error || "Failed to optimize prompt.");
      }

      setLoadingStage("Finalizing results...");
      await new Promise(resolve => setTimeout(resolve, 300));

      const messages = [
        { role: "user", content: text },
        {
          role: "assistant",
          content: data.optimizedPrompt || "",
          explanations: data.explanations || [],
          suggestions: data.suggestions || [],
        },
      ];

      localStorage.setItem(`chat:${id}`, JSON.stringify({ messages }));

      const newSession: Session = {
        id,
        title: generateSessionName(text),
        updatedAt: Date.now(),
      };
      persistSessions([newSession, ...sessions]);

      setLoadingStage("Redirecting...");
      await new Promise(resolve => setTimeout(resolve, 200));
      router.push(`/optimize/${id}`);
    } catch (error: unknown) {
      const errorMessage =
        (error as Error).message || "An unknown error occurred.";
      console.error("Start from home failed", errorMessage);
      toast.error(errorMessage);
    } finally {
      setIsStarting(false);
      setLoadingStage("");
    }
  };

  // Session rename/delete are handled inside SessionCard component mapping below

  const toggleViewMode = () => {
    const newMode = viewMode === "grid" ? "list" : "grid";
    setViewMode(newMode);
    localStorage.setItem("view_mode", newMode);
  };

  const filteredSessions = sessions.filter((s) =>
    s.title.toLowerCase().includes(searchFilter.toLowerCase())
  );

  const quickPrompts = [
    {
      title: "Explain this concept simply",
      instructions: "Please provide a clear and concise explanation of this concept in simple terms that a beginner could understand. Break down any complex ideas into easy-to-digest parts and include relevant examples or analogies to help illustrate the concept."
    },
    {
      title: "Summarize this article",
      instructions: "Please provide a comprehensive summary of this article. Include the main points, key arguments, and any important supporting details. The summary should be concise yet thorough enough to give someone who hasn't read the article a good understanding of its content."
    },
    {
      title: "Generate a report on market trends",
      instructions: "Create a detailed market trends report analyzing current developments in the industry. Include key statistics, emerging patterns, competitive landscape, and future projections. Organize the information with clear sections and provide actionable insights."
    },
    {
      title: "Write a persuasive email",
      instructions: "Compose a compelling and professional email that effectively communicates the key message and encourages the recipient to take the desired action. Use persuasive language, highlight benefits, and include a clear call-to-action. Maintain a professional yet engaging tone throughout."
    },
    {
      title: "Create a funny tweet about AI",
      instructions: "Generate a humorous and engaging tweet about artificial intelligence that would resonate with a tech-savvy audience. The tweet should be witty, original, and no more than 280 characters. Include relevant hashtags if appropriate."
    }
  ];

  return (
    <main className="min-h-[100svh] sm:min-h-screen bg-gradient-to-br from-slate-50 via-white to-blue-50/30 dark:from-gray-950 dark:via-gray-900 dark:to-blue-950/20 relative">
      {isStarting && loadingStage === "Redirecting..." && (
        <div className="fixed inset-0 z-50 bg-gradient-to-br from-blue-500/95 via-purple-500/95 to-indigo-500/95 dark:from-blue-600/95 dark:via-purple-600/95 dark:to-indigo-600/95 backdrop-blur-md flex items-center justify-center animate-fade-in">
          <div className="text-center space-y-6 px-6">
            <div className="relative mx-auto w-24 h-24">
              <div className="absolute inset-0 rounded-full border-4 border-white/30 border-t-white animate-spin"></div>
              <div className="absolute inset-2 rounded-full border-4 border-transparent border-t-white/60 animate-spin-reverse"></div>
              <div className="absolute inset-4 rounded-full border-4 border-transparent border-t-white/40 animate-spin-slow"></div>
            </div>
            <div className="space-y-3">
              <h2 className="text-2xl font-bold text-white drop-shadow-lg">
                Opening Your Optimized Prompt
              </h2>
              <p className="text-white/90 text-sm max-w-md mx-auto">
                Your AI-enhanced prompt is ready. Taking you there now...
              </p>
            </div>
            <div className="flex justify-center gap-2">
              <span className="w-2 h-2 bg-white rounded-full animate-bounce-delay-0"></span>
              <span className="w-2 h-2 bg-white rounded-full animate-bounce-delay-150"></span>
              <span className="w-2 h-2 bg-white rounded-full animate-bounce-delay-300"></span>
            </div>
          </div>
        </div>
      )}
      <div className="container mx-auto px-3 sm:px-6 lg:px-8 py-6 sm:py-8 max-w-4xl">
        <header className="text-center mb-8 sm:mb-12">
          <div className="relative">
            <div className="absolute inset-0 bg-gradient-to-r from-blue-400/20 via-purple-400/20 to-indigo-400/20 blur-3xl -z-10" />
            <div
              className="inline-flex items-center gap-2 px-4 py-2 mb-6 text-sm font-semibold text-blue-700 bg-gradient-to-r from-blue-100/90 to-indigo-100/90 rounded-full backdrop-blur-sm dark:from-blue-900/40 dark:to-indigo-900/40 dark:text-blue-300 border border-blue-200/60 dark:border-blue-800/60 shadow-lg"
              style={{ userSelect: "none" }}
            >
              <Sparkles className="w-4 h-4 animate-pulse" />
              AI-Powered Optimization
            </div>

            <h1 className="text-4xl sm:text-5xl md:text-6xl font-black gradient-text tracking-tight mb-4 leading-tight">
              Prompt Optimizer
            </h1>

            <p className="text-base md:text-lg text-slate-600 dark:text-gray-400 max-w-2xl mx-auto leading-relaxed">
              Transform your ideas into high-performance instructions with
              AI-driven optimization. Get better results with smarter prompts.
            </p>
          </div>
        </header>

        <form onSubmit={handleStartFromHome} className="relative mb-12 animate-fade-in">
          {!hasKey && (
            <div className="absolute -top-3 left-6 z-30 px-3 py-1.5 bg-gradient-to-r from-amber-500/95 to-orange-500/95 dark:from-amber-600/95 dark:to-orange-600/95 text-white text-xs font-semibold rounded-full shadow-lg backdrop-blur-sm border border-white/20">
              <span className="relative flex h-2 w-2 mr-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white/80"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-white"></span>
              </span>
              API Key Required
            </div>
          )}

          <TextareaInput
            ref={textareaRef}
            value={homeInput}
            onChange={setHomeInput}
            onSubmit={handleStartFromHome}
            placeholder={
              hasKey
                ? "What would you like to optimize today?"
                : "Please add your API key in Settings first."
            }
            disabled={!hasKey}
            isLoading={isStarting}
            loadingStage={loadingStage}
            maxLength={1000}
            submitButtonText="Optimize"
          />

          {!homeInput && hasKey && (
            <div className="mt-8">
              <div className="text-center mb-4">
                <h3 className="text-sm font-semibold text-slate-700 dark:text-gray-300 mb-2">
                  Try these popular prompts
                </h3>
                <p className="text-xs text-slate-500 dark:text-gray-500">
                  Click any suggestion to get started quickly
                </p>
              </div>
              <QuickPrompts prompts={quickPrompts} onSelect={setHomeInput} />
            </div>
          )}

          {!hasKey && (
            <div className="mt-6 text-center">
              <div className="bg-gradient-to-r from-amber-50 to-orange-50 dark:from-amber-900/20 dark:to-orange-900/20 rounded-2xl p-6 border border-amber-200/50 dark:border-amber-800/50">
                <div className="w-12 h-12 bg-gradient-to-r from-amber-500 to-orange-500 rounded-xl flex items-center justify-center mx-auto mb-4">
                  <Settings className="w-6 h-6 text-white" />
                </div>
                <h3 className="text-lg font-semibold text-slate-800 dark:text-gray-200 mb-2">
                  Get Started
                </h3>
                <p className="text-sm text-slate-600 dark:text-gray-400 mb-4 max-w-sm mx-auto">
                  {HAS_SECRET_KEY
                    ? "Add your API key to start optimizing prompts with AI"
                    : "Ask the app owner to configure NEXT_PUBLIC_SECRET_KEY before saving API keys."}
                </p>
                <Link
                  href="/settings"
                  className="inline-flex items-center gap-2 px-6 py-3 text-sm font-medium text-white bg-gradient-to-r from-amber-500 to-orange-600 rounded-xl
                           hover:from-amber-600 hover:to-orange-700 transition-all duration-200 hover:scale-105 focus:outline-none focus:ring-2 focus:ring-amber-500/50 shadow-lg"
                >
                  <Settings className="w-4 h-4" />
                  Setup API Key
                </Link>
              </div>
            </div>
          )}
        </form>

        {sessions.length > 0 && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <h2 className="text-xl font-bold text-slate-900 dark:text-gray-100 flex items-center gap-2">
                <Clock className="w-5 h-5 text-slate-500" />
                Recent Optimizations
              </h2>

              <div className="flex items-center gap-3">
                <input
                  type="text"
                  placeholder="Search..."
                  value={searchFilter}
                  onChange={(e) => setSearchFilter(e.target.value)}
                  className="px-3 py-2 text-sm rounded-xl bg-white dark:bg-gray-800 border border-slate-200 dark:border-gray-700
                           focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent
                           placeholder:text-slate-400 dark:placeholder:text-gray-500 w-32 sm:w-40"
                />

                <button
                  onClick={toggleViewMode}
                  className="p-2 rounded-xl bg-white dark:bg-gray-800 border border-slate-200 dark:border-gray-700
                           hover:bg-slate-50 dark:hover:bg-gray-750 transition-colors text-slate-600 dark:text-gray-400"
                  aria-label="Toggle view mode"
                >
                  {viewMode === "grid" ? (
                    <List className="w-4 h-4" />
                  ) : (
                    <Grid className="w-4 h-4" />
                  )}
                </button>
              </div>
            </div>

            {filteredSessions.length === 0 ? (
              <EmptyState
                icon={<Clock className="w-8 h-8 text-white" />}
                title={
                  searchFilter ? "No matching sessions" : "No optimizations yet"
                }
                description={
                  searchFilter
                    ? "Try adjusting your search terms."
                    : "Start by entering a prompt above to create your first optimization."
                }
              />
            ) : (
              <div
                className={
                  viewMode === "grid"
                    ? "grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4"
                    : "space-y-3"
                }
              >
                {filteredSessions.map((session) => (
                  <SessionCard
                    key={session.id}
                    session={session}
                    viewMode={viewMode}
                    onRename={(id, newTitle) => {
                      const updatedSessions = sessions.map((s) =>
                        s.id === id ? { ...s, title: newTitle } : s
                      );
                      persistSessions(updatedSessions);
                    }}
                    onDelete={(id) => {
                      const updatedSessions = sessions.filter(
                        (s) => s.id !== id
                      );
                      persistSessions(updatedSessions);
                      try {
                        localStorage.removeItem(`chat:${id}`);
                        localStorage.removeItem(`coaching:${id}`);
                      } catch (error) {
                        console.error("Failed to remove session item", error);
                      }
                    }}
                    formatTime={formatRelativeTime}
                  />
                ))}
              </div>
            )}
          </div>
        )}

        {sessions.length === 0 && (
          <EmptyState
            icon={<Sparkles className="w-8 h-8 text-white" />}
            title="Ready to optimize your prompts?"
            description="Enter any prompt above and watch our AI transform it into a high-performance instruction."
            action={
              hasKey ? (
                <button
                  onClick={() => textareaRef.current?.focus()}
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-blue-500 to-indigo-600 rounded-xl
                           hover:from-blue-600 hover:to-indigo-700 transition-all duration-200 hover:scale-105 focus:outline-none focus:ring-2 focus:ring-blue-500/50"
                >
                  <Plus className="w-4 h-4" />
                  Start Optimizing
                </button>
              ) : (
                <Link
                  href="/settings"
                  className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-gradient-to-r from-amber-500 to-orange-600 rounded-xl
                           hover:from-amber-600 hover:to-orange-700 transition-all duration-200 hover:scale-105 focus:outline-none focus:ring-2 focus:ring-amber-500/50"
                >
                  <Settings className="w-4 h-4" />
                  Setup API Key
                </Link>
              )
            }
          />
        )}
      </div>
    </main>
  );
}
