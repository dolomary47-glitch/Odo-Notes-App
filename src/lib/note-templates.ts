export interface NoteTemplate {
  id: string;
  name: string;
  icon: string;
  description: string;
  title: string;
  content: string;
  color: string;
}

function formatDate(date: Date): string {
  return date.toLocaleDateString('en-US', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/**
 * Odo Notes — the six core templates.
 * Quick Note · Meeting Notes · Daily Journal · Project Brief ·
 * Reading Notes · Idea Capture
 */
export const NOTE_TEMPLATES: NoteTemplate[] = [
  {
    id: 'quick-note',
    name: 'Quick Note',
    icon: 'Zap',
    description: 'Capture thoughts quickly before they slip away',
    title: `Quick Note - ${formatDate(new Date())}`,
    content: `# Quick Note

## Idea

-

## Why it matters

-

## Next step
- [ ] Define the very next small step`,
    color: '#3B82F6',
  },
  {
    id: 'meeting',
    name: 'Meeting Notes',
    icon: 'Users',
    description: 'Record discussions, decisions, and action items',
    title: `Meeting Notes - ${formatDate(new Date())}`,
    content: `# Meeting Notes

Date: ${formatDate(new Date())}

Participants:

Meeting objective:

## Agenda

-

## Discussion

-

## Decisions

-

## Action Items
- [ ] Add the first action item`,
    color: '#8B5CF6',
  },
  {
    id: 'daily',
    name: 'Daily Journal',
    icon: 'CalendarDays',
    description: 'Personal reflections, day by day',
    title: `Daily Journal - ${formatDate(new Date())}`,
    content: `# Daily Journal

Date: ${formatDate(new Date())}

## Today's Highlights

-

## What I Worked On

-

## Thoughts & Reflections

-

## Tomorrow

-`,
    color: '#F59E0B',
  },
  {
    id: 'project',
    name: 'Project Brief',
    icon: 'FolderKanban',
    description: 'Organize project information in one place',
    title: 'Project Brief',
    content: `# Project Brief

Status:

Created: ${formatDate(new Date())}

Last Updated: ${formatDate(new Date())}

## Overview

-

## Objectives

1.
2.

## Key Information

-

## Tasks

- [ ] Break the project into concrete tasks
- [ ] Assign owners and dates

## Resources & References

-

## Notes

-`,
    color: '#06B6D4',
  },
  {
    id: 'reading',
    name: 'Reading Notes',
    icon: 'BookOpen',
    description: 'Keep summaries and useful ideas from reading',
    title: 'Reading Notes',
    content: `# Reading Notes

Title:

Author:

## Summary

-

## Key Quotes

> ""

## Takeaways

1.
2.

## Useful Ideas

-`,
    color: '#EF4444',
  },
  {
    id: 'idea',
    name: 'Idea Capture',
    icon: 'Lightbulb',
    description: 'Develop new ideas from spark to shape',
    title: 'Idea Capture',
    content: `# Idea Capture

## The Spark

-

## The Problem It Solves

-

## How It Could Work

1.
2.

## Open Questions

-

## First Experiment

- [ ] Run one small experiment this week`,
    color: '#22C55E',
  },
];
